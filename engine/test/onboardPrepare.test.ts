// Atlas runs new-client onboarding, Phase 1 (Alex 2026-11-29): one checklist + ONE "Onboard <client>" card per client,
// the free quote only after payment + form, ✅ approves exactly the quoted request, a duplicate client goes to Riley,
// the first campaign waits for the onboarding call and launches the day warm-up ends, and the mailbox password never
// shows anywhere. In-memory Airtable, fake Close / EmailBison, fake people only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { memAirtable, serveAirtable, type MemAirtable, type Tables } from './fakes/airtableMem.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { ACTIVITY } from '../src/activity.js';
import { ISSUES, IF } from '../src/agents/riley.js';
import { DPR, PURCHASES } from '../src/hq/deliverability.js';
import { routeEvent } from '../src/instant/hooks.js';
import { groupByPile, toCard } from '../src/hq/decisions.js';
import { requestChanges } from '../src/hq/decisionFeedback.js';
import {
  ACCOUNTS, AC, CONTRACTS, CT, DEFAULT_PACKAGE, ONBOARD_ACTION, ONBOARDING, OB, STANDARD_EMAILS, WORKSPACES, buildChecklist, findDuplicates, holdFirstCampaign, launchGate, missingFields,
  onboardApprove, onboardSweep, onboardingView, packageFromText, packageLine, packageOf, prepareClient, progressOf, reminderPlan, strongPassword, type OnboardDeps,
} from '../src/agents/onboarding.js';
import { groupWorkspaces } from '../src/hq/clients.js';

const NOW = new Date('2026-11-29T17:00:00Z');
const H = 3_600_000, D = 24 * H;
const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const ACME = 'recWSACMEGROWTH01', ACME2 = 'recWSACMEGROWTH02', OLD = 'recWSOLDCLIENT001', DULCY = 'recWSDULCY0000002';
const ONB_REC = 'recONBACME0000001', CONTRACT = 'recCONTRACTACME01';
const PW_FIELD = 'fldVSYmIVrxbJrEIo';

// ---------- Pure ----------
test('password: 20 random characters, every class, never a company pattern, never the same twice', () => {
  const a = strongPassword(), b = strongPassword();
  assert.equal(a.length, 20);
  assert.match(a, /[A-Z]/); assert.match(a, /[a-z]/); assert.match(a, /[2-9]/); assert.match(a, /[!@#%*\-_+]/);
  assert.notEqual(a, b);
  assert.ok(!/99\$\$/.test(a), 'not the old fixed suffix');
});

test('package: from the contract text, Alex\'s own number wins, else the default 50 / 100 clearly marked', () => {
  assert.deepEqual(packageFromText('Cold email: 40 domains / 80 inboxes, 3 months'), { domains: 40, inboxes: 80 });
  assert.deepEqual(packageFromText('100 email accounts'), { domains: 50, inboxes: 100 });
  assert.deepEqual(packageFromText('25 .com domains'), { domains: 25, inboxes: 50 });
  assert.equal(packageFromText('Monthly retainer, cold email'), null);
  const def = packageOf(null, { domains: null, inboxes: null, source: '' });
  assert.deepEqual([def.domains, def.inboxes, def.isDefault], [DEFAULT_PACKAGE.domains, DEFAULT_PACKAGE.inboxes, true]);
  assert.match(def.source, /default 50 domains \/ 100 inboxes — confirm/);
  const alex = packageOf({ package_domains: 30, package_inboxes: 60, package_source: 'set by Alex in HQ', package_by: 'Alex' }, { domains: 40, inboxes: 80, source: 'contract' });
  assert.deepEqual([alex.domains, alex.isDefault], [30, false]);
  assert.equal(packageLine('Domains: 40\nand hurry'), 40);
  assert.equal(packageLine('make it bigger'), null);
  assert.equal(packageLine('Domains: 400'), null, 'over the Buy limit');
});

test('missing onboarding fields are named exactly; reminders every 3 days, max 4, stopped by the form', () => {
  assert.deepEqual(missingFields({ id: 'x', created: '', first: 'Jane', last: '', photo: false, suggested: true, pattern: false, answers: 5, domain: '', email: '' }),
    ['Full name (first and last name of who the outreach is sent on behalf of)', 'Profile photo for the inboxes', 'Email name pattern (e.g. first, first.last)']);
  assert.deepEqual(missingFields({ id: 'x', created: '', first: 'Jane', last: 'Doe', photo: true, suggested: true, pattern: true, answers: 9, domain: '', email: '' }), []);
  const r = reminderPlan('2026-11-20', false, 'Jane', '2026-11-29');
  assert.deepEqual(r.map((x) => [x.n, x.due, x.status]), [[1, '2026-11-23', 'ready'], [2, '2026-11-26', 'ready'], [3, '2026-11-29', 'ready'], [4, '2026-12-02', 'later']]);
  assert.match(r[0].text, /^Hi Jane,\n\nJust a friendly reminder to fill out your onboarding form/);
  assert.ok(reminderPlan('2026-11-20', true, 'Jane', '2026-11-29').every((x) => x.status === 'stopped'));
});

test('duplicates: two non-internal records or two EmailBison workspaces; the (internal) copy does not count', () => {
  const one = [{ id: 'recA', name: 'Acme Growth', bisonId: 70 }];
  assert.equal(findDuplicates([...one, { id: 'recB', name: 'Acme Growth (internal)', bisonId: 70 }], [], null, 'acmegrowth'), null);
  assert.equal(findDuplicates([...one, { id: 'recB', name: 'Acme Growth', bisonId: 71 }], [], null, 'acmegrowth')!.records.length, 2);
  assert.equal(findDuplicates(one, [{ id: 'recC', name: 'Acme Inc', bisonId: 72 }], null, 'acmegrowth')!.records.length, 2, 'same onboarding domain');
  assert.equal(findDuplicates(one, [], [{ id: 70, name: 'Acme Growth' }, { id: 75, name: 'Acme Growth' }], 'acmegrowth')!.bison.length, 2);
  assert.equal(findDuplicates(one, [], [{ id: 70, name: 'Acme Growth' }, { id: 5, name: 'Other' }], 'acmegrowth'), null);
});

test('first campaign: held until form + call; launch waits for the warm-up end day', () => {
  assert.deepEqual(holdFirstCampaign({ state: 'open', facts: { form: true, call: 'booked' }, call_done_at: null }, '', NOW), { hold: true, reason: 'waiting for the onboarding call' });
  assert.equal(holdFirstCampaign({ state: 'open', facts: { form: false, call: 'none' }, call_done_at: null }, '', NOW).reason, 'waiting for the onboarding form and call');
  assert.equal(holdFirstCampaign({ state: 'open', facts: { form: true, call: 'none' }, call_done_at: iso(-H) }, '', NOW).hold, false, 'Alex marked the call done');
  assert.equal(holdFirstCampaign(null, iso(-2 * D), NOW).hold, true, 'a brand-new record waits for the checklist');
  assert.equal(holdFirstCampaign(null, '2025-01-01T00:00:00Z', NOW).hold, false, 'an old client keeps the old behaviour');
  assert.deepEqual(launchGate({ state: 'open', warmup_end: '2026-12-10', facts: {} }, NOW), { wait: true, until: '2026-12-10', reason: 'inboxes warm up until 12/10: launch that day' });
  assert.equal(launchGate({ state: 'open', warmup_end: '2026-11-29', facts: {} }, NOW).wait, false, 'the warm-up end day itself');
  assert.equal(launchGate({ state: 'open', warmup_end: null, facts: { inboxes: 0 } }, NOW).wait, true, 'no inboxes yet');
  assert.equal(launchGate(null, NOW).wait, false);
});

// ---------- With Postgres ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db; let tables: Tables; let at: MemAirtable; let srv: { url: string; close: () => void };
let server: http.Server; let port = 0;

function onbFields(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { [OB.fullName]: 'Jane Doe', [OB.salesPerson]: 'Jane Doe', [OB.photo]: 'https://img.example.test/jane.png', [OB.suggested]: 'acmegrowth', [OB.pattern]: 'jane@, jane.doe@',
    [OB.website]: 'https://acmegrowth.example', [OB.domain]: 'acmegrowth.example', [OB.sell]: 'Bookkeeping for dentists', [OB.email]: 'jane@acmegrowth.example', [OB.created]: iso(-2 * H), [OB.ws]: [ACME], ...over };
}
function seedTables(o: { paid?: boolean; form?: boolean; onb?: Record<string, unknown> } = {}) {
  tables = {
    [WORKSPACES]: {
      [ACME]: { Name: 'Acme Growth', ID: 70, Status: 'Active', 'Client Type': 'Paying Client', Created: iso(-3 * D), 'Initial Payment Received': !!o.paid, Onboarding: o.form ? [ONB_REC] : [], Contracts: [CONTRACT], 'Slack Channel': 'C0FAKE' },
      [OLD]: { Name: 'Old Client', ID: 66, Status: 'Active', 'Client Type': 'Paying Client', Created: '2025-02-01T00:00:00Z' },
      [DULCY]: { Name: 'Dulcy', ID: 2, Status: 'Active', 'Client Type': 'Internal', Created: iso(-1 * D) },
    },
    [CONTRACTS]: { [CONTRACT]: { [CT.status]: 'completed', [CT.completed]: iso(-3 * D), [CT.signer]: 'Jane Doe', [CT.signerEmail]: 'jane@acmegrowth.example', [CT.closeLead]: 'lead_acme01', [CT.scope]: 'Cold email: 40 domains / 80 inboxes' } },
    [ONBOARDING]: o.form ? { [ONB_REC]: onbFields(o.onb) } : {},
    [PURCHASES]: {}, [DECISIONS]: {}, [ACTIVITY]: {}, [ISSUES]: {}, [ACCOUNTS]: {},
  };
  at = memAirtable(tables);
}
/** New fake data, and the HTTP face (for stages run by the worker) serves it. */
async function seed(o: Parameters<typeof seedTables>[0] = {}) {
  seedTables(o);
  if (srv) srv.close();
  srv = await serveAirtable(at);
}
const fakeClose: OnboardDeps['close'] = {
  async leadsByEmail() { return []; },
  async activities() {
    return [
      { id: 'acti_1', type: 'Meeting', at: iso(-2 * D), startsAt: iso(-D), subject: 'Dulcy onboarding call', text: '', direction: '', status: '', disposition: '', durationSec: null, userName: '' },
      { id: 'acti_2', type: 'Email', at: iso(-3 * D), templateId: STANDARD_EMAILS.thanks, subject: 'Welcome', text: '', direction: 'outgoing', status: 'sent', disposition: '', durationSec: null, userName: '' },
    ];
  },
};
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv),
    airtableApiKey: 'at', airtableBaseUrl: srv?.url ?? '', dryRun: true, liveStages: ['atlas.onboard_prepare', 'atlas.onboard_approve', 'atlas.replier_draft'], knowledgeDir: '/nonexistent', atlasOnboardingOn: true, ...over };
}
const deps = (over: Partial<OnboardDeps> = {}): OnboardDeps => ({ db, cfg: cfg(), at, dryRun: false, now: NOW, close: fakeClose, ...over });
const rows = async () => (await db.query(`SELECT * FROM client_onboarding ORDER BY id`)).rows;
const cards = () => Object.entries(tables[DECISIONS]).filter(([, f]) => f[DF.action] === ONBOARD_ACTION);
const requests = () => Object.entries(tables[PURCHASES]);
/** n8n's quote on Atlas's request (what "Generate Domain IDeas" → v4 writes). */
function n8nQuotes(dpr: string, total: number, at = iso(-H), n = 40) {
  Object.assign(tables[PURCHASES][dpr], { [DPR.status]: 'Ready for Approval', [DPR.quoteToday]: total, [DPR.monthlyCost]: n * 2 * 2.5, [DPR.quoteAt]: at, [DPR.available]: n, [DPR.mailboxes]: n * 2,
    [DPR.selected]: Array.from({ length: n }, (_, i) => `getacmegrowth${i}.com`).join('\n') });
}

before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  await seed();
  server = createServer(db, cfg(), { at: { list: (...a: Parameters<MemAirtable['list']>) => at.list(...a), get: (...a: Parameters<MemAirtable['get']>) => at.get(...a), create: (...a: Parameters<MemAirtable['create']>) => at.create(...a), update: (...a: Parameters<MemAirtable['update']>) => at.update(...a) } as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); srv.close(); await db.end(); } });
beforeEach(async () => {
  if (skip) return;
  await seed();
  await db.query('TRUNCATE client_onboarding, campaign_plans, replier_drafts, hq_agent_tasks, hq_decision_feedback, jobs, steps, receipts, events, job_reruns RESTART IDENTITY CASCADE');
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
});

test('signals reach Atlas: Airtable / n8n "client_signed", "payment_received", "onboarding_form" start atlas.onboard_prepare (only when on)', { skip }, () => {
  for (const [src, ev] of [['airtable', 'client_signed'], ['n8n', 'payment_received'], ['airtable', 'onboarding_form']] as const) {
    const r = routeEvent(src, { event: ev, wsRec: ACME }, {}, cfg());
    assert.deepEqual(r.jobs.map((j) => [j.kind, j.recordId, j.input?.wsRec]), [['atlas.onboard_prepare', 'atlas-onboard', ACME]]);
  }
  assert.deepEqual(routeEvent('airtable', { event: 'client_signed' }, {}, cfg({ atlasOnboardingOn: false })).jobs, []);
});

test('idempotent: 2 signals (and a third for one client) → 1 checklist, 1 card, 1 purchase request, 1 password', { skip }, async () => {
  await seed({ paid: true, form: true });
  const a = await onboardSweep(deps());
  assert.deepEqual(a.results.map((r) => r.client), ['Acme Growth'], 'only the new paying client (not Dulcy, not the old client)');
  assert.equal(a.results[0].card, 'posted');
  await onboardSweep(deps());
  await onboardSweep(deps(), { wsRec: ACME });
  assert.equal((await rows()).length, 1);
  assert.equal(cards().length, 1);
  assert.equal(requests().length, 1, 'one purchase request, never a second');
  const [dprId, dpr] = requests()[0];
  assert.deepEqual([dpr[DPR.status], dpr[DPR.count], dpr[DPR.provider]], ['Generate Domains', 40, 'Google'], 'Draft → Quote (free), 40 domains from the contract');
  assert.deepEqual(dpr[DPR.client], [ACME]);
  assert.equal(dpr[DPR.approve], undefined, 'nothing approved, nothing bought');
  const row = (await rows())[0];
  assert.equal(row.dpr_rec, dprId);
  assert.ok(row.password_set_at, 'the password was set once');
  const pw = String(tables[ONBOARDING][ONB_REC][PW_FIELD] ?? '');
  assert.equal(pw.length, 20, 'one random strong password on the Onboarding record (the field the purchase flow reads)');
  // Atlas's task: real steps.
  const t = (await db.query(`SELECT * FROM hq_agent_tasks WHERE source_key=$1`, [`onboard:${ACME}`])).rows[0];
  assert.equal(t.agent, 'Atlas'); assert.equal(t.title, 'Onboard Acme Growth'); assert.equal(Number(t.progress_total), 11);
  assert.ok(Number(t.progress_step) >= 5, `steps done: ${t.progress_step}`);
  // The checklist read the real sources.
  const by = Object.fromEntries((row.checklist as { key: string; status: string; text: string }[]).map((i) => [i.key, i]));
  assert.equal(by.signed.status, 'done'); assert.match(by.signed.text, /Contract completed/);
  assert.equal(by.paid.status, 'done'); assert.equal(by.form.status, 'done');
  assert.equal(by.call.status, 'done'); assert.match(by.call.text, /Close meeting/);
  assert.equal(by.package.status, 'done'); assert.match(by.package.text, /40 domains \/ 80 inboxes \(from the signed contract/);
  assert.equal(by.quote.status, 'waiting'); assert.match(by.quote.text, /Quote asked \(Generate Domains\)/);
  assert.equal((row.facts as any).emails.thanks.startsWith('sent'), true, 'the thank-you email went out (Close template)');
  assert.equal((row.facts as any).emails.portal, 'not found in Close');
});

test('a duplicate client (a second Workspace IDs record or EmailBison workspace) raises a Riley issue, tells Alex, buys nothing', { skip }, async () => {
  await seed({ paid: true, form: true });
  tables[WORKSPACES][ACME2] = { Name: 'Acme Growth', ID: 71, Status: 'Active', 'Client Type': 'Paying Client', Created: iso(-D) };
  const r = await onboardSweep(deps());
  assert.equal(r.results.length, 1, 'one client, one row');
  const issues = Object.values(tables[ISSUES]);
  assert.equal(issues.length, 1);
  assert.match(String(issues[0][IF.title]), /^Onboarding: two client records for Acme Growth/);
  assert.match(String(issues[0][IF.error]), /EmailBison 70.*EmailBison 71|EmailBison 71.*EmailBison 70/);
  assert.equal(requests().length, 0, 'no purchase request');
  assert.equal(tables[ONBOARDING][ONB_REC][PW_FIELD], undefined, 'no password written');
  assert.equal(cards().length, 1);
  assert.match(String(cards()[0][1][DF.issue]), /Two client records found/);
  assert.ok(Object.values(tables[ACTIVITY]).some((a) => /two client records found, nothing bought/.test(String(Object.values(a)[0]))), 'Alex is told (Activity Log + the card)');
  assert.equal((await rows())[0].state, 'duplicate');
  await onboardSweep(deps());
  assert.equal(Object.values(tables[ISSUES]).length, 1, 'raised once for the same records');
  // Two EmailBison workspaces with the name (one Airtable record).
  await seed({ paid: true, form: true });
  await db.query('TRUNCATE client_onboarding, hq_agent_tasks RESTART IDENTITY CASCADE');
  await onboardSweep(deps({ bisonWorkspaces: async () => [{ id: 70, name: 'Acme Growth' }, { id: 88, name: 'Acme Growth' }] }));
  assert.equal(Object.values(tables[ISSUES]).length, 1);
  assert.match(String(Object.values(tables[ISSUES])[0][IF.error]), /EmailBison workspace 88/);
  assert.equal(requests().length, 0);
});

test('missing onboarding fields: the card names them; no password, no quote', { skip }, async () => {
  await seed({ paid: true, form: true, onb: { [OB.photo]: '', [OB.pattern]: '', [OB.fullName]: 'Jane', [OB.salesPerson]: '' } });
  await onboardSweep(deps());
  assert.equal(requests().length, 0);
  assert.equal(tables[ONBOARDING][ONB_REC][PW_FIELD], undefined);
  const [, card] = cards()[0];
  assert.equal(card[DF.title], 'Onboard Acme Growth');
  assert.match(String(card[DF.issue]), /Not quoted yet\. Missing from the onboarding form: Full name \(first and last name of who the outreach is sent on behalf of\); Profile photo for the inboxes; Email name pattern \(e\.g\. first, first\.last\)\./);
  assert.match(String(card[DF.fix]), /^Nothing to buy yet/);
  assert.deepEqual(JSON.parse(String(card[DF.actionInput])), { onboardingId: 1, dpr: null, total: null, round: 1 });
  assert.match(String(card[DF.checked]), /Missing · Domains \+ inboxes quoted: Missing from the onboarding form/);
});

test('the quote only after payment AND form; reminders wait as ready-to-send text', { skip }, async () => {
  await seed({ paid: false, form: false });
  await onboardSweep(deps());
  assert.equal(requests().length, 0); assert.equal(cards().length, 0, 'no card before payment + form');
  let row = (await rows())[0];
  assert.deepEqual((row.reminders as unknown[]).length, 0, 'no form email yet = no reminders');
  // Paid, no form yet: reminders from the payment day; still no quote, no card.
  tables[WORKSPACES][ACME]['Initial Payment Received'] = true;
  tables[WORKSPACES][ACME].Created = iso(-8 * D);
  await db.query(`UPDATE client_onboarding SET created_at=$1`, [iso(-7 * D)]);
  await onboardSweep(deps());
  assert.equal(requests().length, 0); assert.equal(cards().length, 0);
  row = (await rows())[0];
  const rem = row.reminders as { n: number; status: string }[];
  assert.deepEqual(rem.map((x) => x.status), ['ready', 'ready', 'later', 'later'], 'every 3 days from the payment day, max 4');
  // The form comes in: password, request, free quote.
  tables[WORKSPACES][ACME].Onboarding = [ONB_REC];
  tables[ONBOARDING][ONB_REC] = onbFields();
  await onboardSweep(deps());
  assert.equal(requests().length, 1);
  assert.equal(requests()[0][1][DPR.status], 'Generate Domains');
  row = (await rows())[0];
  assert.ok((row.reminders as { status: string }[]).every((x) => x.status === 'stopped'), 'reminders stop on submit');
  assert.ok(Object.values(tables[ACTIVITY]).some((a) => Object.values(a).includes('Atlas')), 'the request is logged as Atlas\'s');
});

test('the form must settle 10 minutes (the form automation writes its own password first)', { skip }, async () => {
  await seed({ paid: true, form: true, onb: { [OB.created]: iso(-2 * 60_000) } });
  await onboardSweep(deps());
  assert.equal(tables[ONBOARDING][ONB_REC][PW_FIELD], undefined);
  assert.equal(requests().length, 0);
  await onboardSweep(deps({ now: new Date(NOW.getTime() + 15 * 60_000) }));
  assert.equal(String(tables[ONBOARDING][ONB_REC][PW_FIELD]).length, 20);
  assert.equal(requests().length, 1);
});

test('✅ on the card approves exactly the quoted request (same as HQ Approve); a changed quote buys nothing', { skip }, async (t) => {
  await seed({ paid: true, form: true });
  tables[PURCHASES].recDPROTHER000001 = { [DPR.request]: 'Someone else - 5 domains', [DPR.client]: [OLD], [DPR.status]: 'Ready for Approval', [DPR.quoteToday]: 50 };
  await onboardSweep(deps());
  const dpr = (await rows())[0].dpr_rec as string;
  n8nQuotes(dpr, 524.5);
  await onboardSweep(deps());
  const [decId, card] = cards()[0];
  assert.deepEqual(JSON.parse(String(card[DF.actionInput])), { onboardingId: 1, dpr, total: 524.5, round: 1 });
  assert.match(String(card[DF.issue]), /Quote: 40 domains × 2 inboxes = 80 Google inboxes, \$524\.50 today, \$200\.00 a month\. Good until /);
  assert.match(String(card[DF.fix]), /^✅ = buy exactly this quote: 40 domains × 2 = 80 inboxes for \$524\.50 today/);
  assert.match(String(card[DF.details]), /getacmegrowth0\.com/);
  assert.equal(toCard({ id: decId, fields: card }).pile, 'Campaigns');
  // Members never see it (a price is on it).
  assert.equal(Object.values(groupByPile([toCard({ id: decId, fields: { ...card, [DF.status]: 'Waiting' } })], false)).flat().length, 0);
  // ✅ → the decisions loop runs atlas.onboard_approve (Alex's ✅ only). The stage judges the quote's age on the real
  // clock, so the ✅ is pressed at the test's fixed NOW (the quote is 1 h old), whatever the time of day the suite runs.
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  tables[DECISIONS][decId][DF.status] = 'Approved'; tables[DECISIONS][decId][DF.decidedBy] = 'Alex';
  const slack = { async post() { return { channel: 'C1', ts: '1.1' }; }, async reactions() { return []; }, async react() { /* */ } };
  const tick = await decisionsTick(db, { ...cfg(), dryRun: false, slackDecisionsOn: false }, at, slack);
  assert.equal(tick.started, 1);
  const job = (await db.query(`SELECT id, kind, input FROM jobs WHERE request_id=$1`, [`decision:${decId}`])).rows[0];
  assert.equal(job.kind, 'atlas.onboard_approve');
  for (let i = 0; i < 5; i++) await runOnce(db, { ...cfg({ airtableBaseUrl: srv.url }), dryRun: false });
  t.mock.timers.reset();
  const j = await getJob(db, Number(job.id));
  assert.equal(j!.job.status, 'succeeded', JSON.stringify(j!.job.error));
  assert.equal(j!.job.result.approved, true, String(j!.job.result.message));
  assert.equal(tables[PURCHASES][dpr][DPR.approve], true, 'Approve Purchase ticked on that exact request');
  assert.equal(tables[PURCHASES].recDPROTHER000001[DPR.approve], undefined, 'no other request touched');
  // A changed quote: nothing bought.
  await seed({ paid: true, form: true });
  await db.query('TRUNCATE client_onboarding, hq_agent_tasks RESTART IDENTITY CASCADE');
  await onboardSweep(deps());
  const dpr2 = (await rows())[0].dpr_rec as string;
  n8nQuotes(dpr2, 524.5); await onboardSweep(deps());
  const input = JSON.parse(String(cards()[0][1][DF.actionInput]));
  tables[PURCHASES][dpr2][DPR.quoteToday] = 610; // n8n re-quoted at another price behind the card
  const r = await onboardApprove({ db, cfg: cfg(), at, dryRun: false, now: NOW }, input, 'Alex');
  assert.equal(r.approved, false); assert.match(r.message, /^Nothing bought:/);
  assert.equal(tables[PURCHASES][dpr2][DPR.approve], undefined);
  // An expired quote: nothing bought either.
  const late = await onboardApprove({ db, cfg: cfg(), at, dryRun: false, now: new Date(NOW.getTime() + 30 * H) }, input, 'Alex');
  assert.equal(late.approved, false); assert.match(late.message, /older than 24 hours/);
  // Dry run (atlas.onboard_approve not live): nothing bought.
  const dry = await onboardApprove({ db, cfg: cfg(), at, dryRun: true, now: NOW }, { ...input, total: 524.5 }, 'Alex');
  assert.equal(dry.approved, false);
});

test('a refreshed quote updates the SAME card (re-posted in Slack for the new price); ✅ before a quote reopens it, never a second card', { skip }, async () => {
  await seed({ paid: true, form: true });
  await onboardSweep(deps());
  const dpr = (await rows())[0].dpr_rec as string;
  n8nQuotes(dpr, 524.5); await onboardSweep(deps());
  const [decId] = cards()[0];
  Object.assign(tables[DECISIONS][decId], { [DF.status]: 'Waiting', [DF.slackTs]: '111.222', [DF.slackChannel]: 'C1' });
  // The quote expires (25 h): Atlas asks for a new one (Draft → Generate Domains); n8n answers with a new price.
  await onboardSweep(deps({ now: new Date(NOW.getTime() + 25 * H) }));
  assert.equal(tables[PURCHASES][dpr][DPR.status], 'Generate Domains', 'expired quote → re-quoted (free)');
  n8nQuotes(dpr, 530, iso(25 * H));
  await onboardSweep(deps({ now: new Date(NOW.getTime() + 26 * H) }));
  assert.equal(cards().length, 1, 'still one card');
  const c = tables[DECISIONS][decId];
  assert.equal(JSON.parse(String(c[DF.actionInput])).total, 530);
  assert.deepEqual([c[DF.status], c[DF.slackTs]], ['New', ''], 'a new price is posted again before a ✅ counts');
  // Request changes "Domains: 30": the package changes, the same request is re-quoted, the card stays open.
  const owner = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } as any;
  const rc = await requestChanges({ at, db, cfg: cfg(), user: owner, owner: true }, decId, { text: 'Domains: 30' });
  assert.equal(rc.status, 200, rc.error); assert.equal(rc.closed, false);
  await onboardSweep(deps({ now: new Date(NOW.getTime() + 26 * H) }));
  assert.deepEqual([tables[PURCHASES][dpr][DPR.count], tables[PURCHASES][dpr][DPR.status]], [30, 'Generate Domains']);
  assert.equal(requests().length, 1);
  assert.equal(cards().length, 1);

  // ✅ pressed before there was a quote: that run buys nothing; the quote reopens the same card (round 2).
  await seed({ paid: true, form: true, onb: { [OB.photo]: '' } });
  await db.query('TRUNCATE client_onboarding, hq_agent_tasks, jobs RESTART IDENTITY CASCADE');
  await onboardSweep(deps());
  const [early] = cards()[0];
  const first = await onboardApprove({ db, cfg: cfg(), at, dryRun: false, now: NOW }, JSON.parse(String(tables[DECISIONS][early][DF.actionInput])), 'Alex');
  assert.equal(first.approved, false); assert.match(first.message, /no quote on the card yet/);
  tables[DECISIONS][early][DF.status] = 'Done';
  tables[ONBOARDING][ONB_REC] = onbFields();
  await onboardSweep(deps());
  const d2 = (await rows())[0].dpr_rec as string;
  n8nQuotes(d2, 524.5); await onboardSweep(deps());
  assert.equal(cards().length, 1);
  const re = tables[DECISIONS][early];
  assert.equal(re[DF.status], 'New');
  assert.equal(JSON.parse(String(re[DF.actionInput])).round, 2);
  re[DF.status] = 'Approved';
  const slack = { async post() { return { channel: 'C1', ts: '1.1' }; }, async reactions() { return []; }, async react() { /* */ } };
  await decisionsTick(db, { ...cfg(), dryRun: false, slackDecisionsOn: false }, at, slack);
  assert.ok((await db.query(`SELECT 1 FROM jobs WHERE request_id=$1`, [`decision:${early}:r2`])).rowCount, 'round 2 is its own run');
});

test('the mailbox password never appears in the card, the checklist, the API, the jobs, the logs or the Activity Log', { skip }, async () => {
  await seed({ paid: true, form: true });
  await onboardSweep(deps());
  const dpr = (await rows())[0].dpr_rec as string;
  n8nQuotes(dpr, 524.5);
  // A full stage run through the worker too (job result + steps + events are stored).
  const q = await enqueue(db, { kind: 'atlas.onboard_prepare', recordId: 'atlas-onboard', input: { wsRec: ACME }, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 5; i++) await runOnce(db, { ...cfg({ airtableBaseUrl: srv.url }), dryRun: false });
  assert.equal((await getJob(db, q.job.id))!.job.status, 'succeeded');
  const pw = String(tables[ONBOARDING][ONB_REC][PW_FIELD]);
  assert.equal(pw.length, 20);
  const dump = JSON.stringify({
    onboarding: await rows(), jobs: (await db.query('SELECT * FROM jobs')).rows, steps: (await db.query('SELECT * FROM steps')).rows, events: (await db.query('SELECT * FROM events')).rows,
    tasks: (await db.query('SELECT * FROM hq_agent_tasks')).rows, decisions: tables[DECISIONS], activity: tables[ACTIVITY], issues: tables[ISSUES], purchases: tables[PURCHASES],
    view: await onboardingView(db, [ACME], true),
  });
  assert.ok(!dump.includes(pw), 'the password is nowhere but the Onboarding record');
  // HQ API, owner and member.
  const login = (email: string, password: string) => new Promise<string>((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? ''));
    });
    req.on('error', reject); req.write(JSON.stringify({ email, password })); req.end();
  });
  const get = (path: string, cookie: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    http.get({ host: '127.0.0.1', port, path, headers: { host, cookie } }, (res) => { const c: Buffer[] = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(c).toString('utf8') })); }).on('error', reject);
  });
  const owner = await get(`/hq/api/clients/${ACME}/onboarding`, await login('alex@dulcy.io', 'correct horse battery staple'));
  assert.equal(owner.status, 200, owner.text);
  const ob = JSON.parse(owner.text).onboarding;
  assert.equal(ob.total, 11); assert.equal(ob.quote.total, 524.5, 'the owner sees the price');
  assert.ok(!owner.text.includes(pw));
  const member = await get(`/hq/api/clients/${ACME}/onboarding`, await login('josh@dulcy.io', 'josh long password 1'));
  assert.equal(member.status, 200);
  assert.equal(JSON.parse(member.text).onboarding.quote.total, undefined, 'members never see the price');
  assert.ok(!member.text.includes(pw) && !member.text.includes('524.5'));
});

test('an existing client that already has its inboxes gets a checklist but no purchase and no card (MJJ rule)', { skip }, async () => {
  await seed({ paid: true, form: true });
  tables[ACCOUNTS] = { recACCOUNT00000001: { [AC.client]: [ACME], [AC.email]: 'jane@getacme.com', [AC.emailId]: 501, [AC.workspaceId]: 70, [AC.warmupStart]: '2026-10-01' } };
  await onboardSweep(deps());
  assert.equal(requests().length, 0); assert.equal(cards().length, 0);
  assert.equal(tables[ONBOARDING][ONB_REC][PW_FIELD], undefined, 'their one password stays as it is');
  const items = (await rows())[0].checklist as { key: string; status: string; text: string }[];
  assert.match(items.find((i) => i.key === 'quote')!.text, /already has 0 domains \/ 1 inboxes/);
  assert.deepEqual(items.filter((i) => i.key === 'inboxes' || i.key === 'warmup').map((i) => i.status), ['done', 'done']);
});

test('checklist: inboxes in the wrong EmailBison workspace are a problem; warm-up end = latest start + 14 days', () => {
  const f: any = {
    client: 'Acme', wsRec: ACME, bisonId: 70, group: [], signed: { ok: true, text: 's', at: '' }, paid: { ok: true, text: 'p', at: '' }, onboarding: null, formSubmitted: true,
    call: { state: 'done', at: '', source: 'x' }, packageHint: { domains: 40, inboxes: 80, source: 'contract' }, dprs: [{ id: 'recD', request: '', status: 'Completed', count: 40, approved: true, error: '', total: 500, monthly: 200, quoteAt: '', available: 40, mailboxes: 80, selected: [], orderId: 'o' }],
    accounts: { total: 80, inWorkspace: 78, wrongWorkspace: 2, notInBison: 0, warmupStart: '2026-11-25', liveCheck: '' }, domains: 40, emails: null, slackChannel: true, signer: { name: '', email: '' }, replier: null, plan: null, duplicate: null, notes: [],
  };
  const items = buildChecklist(f, { dpr_rec: 'recD', package_domains: null, package_inboxes: null, package_source: null, package_by: null, call_done_at: null, call_done_by: null, password_set_at: 'x' }, NOW);
  const by = Object.fromEntries(items.map((i) => [i.key, i]));
  assert.equal(by.inboxes.status, 'failed'); assert.match(by.inboxes.text, /2 in ANOTHER workspace/);
  assert.equal(by.warmup.status, 'waiting'); assert.match(by.warmup.text, /^Ends 12\/9 \(warm-up started 11\/25 \+ 14 days\)/);
  assert.equal(by.approved.status, 'done');
  assert.deepEqual(progressOf(items).label, 'Inboxes live in the right EmailBison workspace');
});

// ---------- The first campaign waits (campaign pipeline) ----------
test('the new-client campaign trigger waits for form + call; the plan gets launch = warm-up end and waits before its inboxes', { skip }, async () => {
  await seed({ paid: true, form: true });
  const pcfg = (): Config => ({ ...cfg({ airtableBaseUrl: srv.url }), dryRun: true, liveStages: ['campaign.pipeline'], atlasCampaignsOn: true, campaignPlansMaxOpen: 2 });
  const runPipeline = async () => {
    const q = await enqueue(db, { kind: 'campaign.pipeline', recordId: `campaign-pipeline-${Math.random()}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
    for (let i = 0; i < 10; i++) { await runOnce(db, pcfg()); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
    throw new Error('pipeline did not settle');
  };
  // The checklist says: form in, call not done (no Close).
  await onboardSweep(deps({ close: null }));
  let j = await runPipeline();
  assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
  assert.match(String(j.result.message), /first campaign for Acme Growth held: waiting for the onboarding call/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans WHERE trigger_key=$1`, [`new:${ACME}`])).rows[0].n, 0, 'no plan yet');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans WHERE trigger_key=$1`, [`new:${OLD}`])).rows[0].n, 1, 'an old client keeps the old behaviour');
  // Alex marks the call done; the inboxes are live with a warm-up start → the plan starts with launch = warm-up end.
  await db.query(`UPDATE client_onboarding SET call_done_at=now(), call_done_by='Alex'`);
  tables[ACCOUNTS] = { recACCOUNT00000001: { [AC.client]: [ACME], [AC.email]: 'jane@getacme.com', [AC.emailId]: 501, [AC.workspaceId]: 70, [AC.warmupStart]: '2026-11-27' } };
  await onboardSweep(deps({ close: null }));
  assert.equal((await db.query(`SELECT to_char(warmup_end,'YYYY-MM-DD') AS d FROM client_onboarding`)).rows[0].d, '2026-12-11');
  await db.query(`DELETE FROM campaign_plans`);
  j = await runPipeline();
  const plan = (await db.query(`SELECT id, state, to_char(launch_not_before,'YYYY-MM-DD') AS lnb FROM campaign_plans WHERE trigger_key=$1`, [`new:${ACME}`])).rows[0];
  assert.ok(plan, String(j.result.message));
  assert.equal(plan.lnb, '2026-12-11', 'launch set for the warm-up end day');
  // Later the plan is ready to build (client approved, spintax done): it waits until that day, then picks inboxes and builds.
  const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
  tables[CAMPAIGNS] = { recCAMPAIGNACME01: { fldZABZwE9SmnwMv3: 'Spintax Generated' } };
  tables['tblMSOBJ0wMgxSg4l'].recACCOUNT00000001.fldvyAN2hm6gmfG86 = 'connected';
  await db.query(`UPDATE campaign_plans SET state='spintax', campaign_rec='recCAMPAIGNACME01', lead_list_rec='recLEADLISTACME01', plan=$2, copy=$3 WHERE id=$1`,
    [plan.id, JSON.stringify({ campaign_name: '[Acme] test', angles: [], objections_to_preempt: [], questions_for_alex: [] }), JSON.stringify({ email1: [], followups: [] })]);
  tables['tblVOg9BkPOMmnitt'] = { recLEADLISTACME01: {} };
  await runPipeline();
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=$1`, [plan.id])).rows[0].state, 'warmup_wait');
  assert.equal(tables[CAMPAIGNS].recCAMPAIGNACME01.fldsvWSdSkH8y16wW, undefined, 'Build not pressed before warm-up ends');
  await db.query(`UPDATE client_onboarding SET warmup_end='2026-11-01'`);
  await runPipeline();
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=$1`, [plan.id])).rows[0].state, 'building');
  assert.equal(tables[CAMPAIGNS].recCAMPAIGNACME01.fldsvWSdSkH8y16wW, 'Build Campaign');
});

test('groups: the "(internal)" copy is the same client, never a duplicate', () => {
  const ws = [{ id: 'recA', fields: { Name: 'Acme Growth', Status: 'Active' } }, { id: 'recB', fields: { Name: 'Acme Growth (internal)', Status: 'Active' } }];
  assert.equal(groupWorkspaces(ws as any).length, 1);
});
