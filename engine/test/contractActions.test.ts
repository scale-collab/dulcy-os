// Cole resends, voids, or changes and resends a Dulcy Sign contract from HQ chat (Alex, 2026-12-03: "if something expires
// and I ask him to resend it he should, and make changes or take one out"). ONE Decision card each; nothing is written to
// the contract until Alex's own ✅ on that card. Expired = void the old one, a new row with the same terms, Issue
// invitation once prepared. The Contracts write guard is an allow-list: Action / Review Status only via these handlers.
// In-memory Airtable only: nothing real is called, nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { decide } from '../src/hq/decisions.js';
import { HOLD_ACTIONS, holdReason } from '../src/hq/autoApprove.js';
import { STAGES } from '../src/stages/index.js';
import { DRAFT_F, contractFields, validateDraft } from '../src/hq/contracts.js';
import { checkSteps } from '../src/agents/runChange.js';
import { _resetLookupSchema } from '../src/hq/chatLookup.js';
import {
  ACTION_F, APPROVED_TO_SEND, CONTRACTS_TABLE, CONTRACT_ID_F, HQ_NEVER_WRITE, PDF_F, REVIEW_F, STATUS_F, contractWriteProblem,
} from '../src/hq/contractGuard.js';
import {
  CONTRACT_ACTIONS, CONTRACT_KIND, CONTRACT_TOOL_NAMES, ISSUE_KIND, KF, applyChanges, approvedGrant, changedLines, contractCardFields, contractGuide, contractRow,
  contractRuntime, draftFromRow, matchContracts, planFor, runContractTool, writeContract, type ContractGrant,
} from '../src/hq/contractActions.js';
import { contractChangesFrom } from '../src/hq/cardRevise.js';
import { memAirtable, type MemAirtable, type Tables } from './fakes/airtableMem.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

const TODAY = '2026-12-03';
const ACME = 'recCtrAcme0000001', ACME2 = 'recCtrAcme0000002', BOLT = 'recCtrBolt0000001', TESTC = 'recCtrTest0000001', DONE = 'recCtrDone0000001', DRAFTC = 'recCtrDraf0000001';
const terms = (company: string, email: string, extra: Record<string, unknown> = {}) => ({
  [DRAFT_F.title]: `${company} – Dulcy Media agreement`, [DRAFT_F.company]: company, [DRAFT_F.legalName]: `${company} LLC`, [DRAFT_F.signer]: 'Pat Doe',
  [DRAFT_F.signerEmail]: email, [DRAFT_F.type]: 'Monthly / Retainer', [DRAFT_F.fee]: 1500, [DRAFT_F.start]: '2026-12-01', [DRAFT_F.address]: '1 Main St, Austin TX',
  [DRAFT_F.service]: 'Cold email outreach', [DRAFT_F.scope]: 'Lead lists, copy, sending', [DRAFT_F.term]: 'Month to month, 14-day notice', [DRAFT_F.billing]: 'Monthly',
  [DRAFT_F.currency]: 'USD', [DRAFT_F.ws]: ['recWsFake00000001'], [DRAFT_F.test]: false, [KF.template]: ['recTplFake0000001'], [KF.dulcySigner]: 'Alexander Woung', [KF.dulcyEmail]: 'alex@dulcy.io',
  ...extra,
});
function world(): Tables {
  return {
    [CONTRACTS_TABLE]: {
      [ACME]: terms('Acme Roofing', 'pat@acmeroofing.com', { [STATUS_F]: 'sent', [CONTRACT_ID_F]: 'ctr_acme', [REVIEW_F]: APPROVED_TO_SEND, [KF.sentAt]: '2026-11-20T15:00:00.000Z' }),
      [ACME2]: terms('Acme Roofing', 'pat@acmeroofing.com', { [DRAFT_F.title]: 'Acme Roofing – addendum', [STATUS_F]: 'expired', [CONTRACT_ID_F]: 'ctr_acme_2' }),
      [BOLT]: terms('Bolt Plumbing', 'sam@boltplumbing.com', { [DRAFT_F.signer]: 'Sam Lee', [STATUS_F]: 'expired', [CONTRACT_ID_F]: 'ctr_bolt', [REVIEW_F]: APPROVED_TO_SEND, [KF.sentAt]: '2026-11-01T15:00:00.000Z' }),
      [TESTC]: terms('Test Co', 'qa@dulcy.io', { [DRAFT_F.test]: true, [STATUS_F]: 'sent', [CONTRACT_ID_F]: 'ctr_test' }),
      [DONE]: terms('Signed Inc', 'ceo@signed.com', { [STATUS_F]: 'completed', [CONTRACT_ID_F]: 'ctr_done' }),
      [DRAFTC]: terms('Fresh Co', 'jo@fresh.co', { [KF.snapshot]: JSON.stringify({ version: 2, preparationId: 'prep_1' }) }),
    },
    [DECISIONS]: {},
  };
}
let tables: Tables; let mem: MemAirtable;
beforeEach(async () => {
  tables = world(); mem = memAirtable(tables);
  contractRuntime.at = () => mem as any;
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, hq_card_links, hq_card_revisions RESTART IDENTITY CASCADE');
});
const row = (rec: string) => contractRow({ id: rec, fields: tables[CONTRACTS_TABLE][rec] });
const fakeDb = { query: async () => ({ rows: [] }) } as unknown as Db;
const ctx = (over: Record<string, unknown> = {}) => ({ db: (skip ? fakeDb : db), at: mem as any, owner: true, asked: false, agent: 'Cole', threadId: 7, by: 'Alex Woung', today: TODAY, ...over });
const cards = () => Object.entries(tables[DECISIONS]);
const card = (rec: string) => tables[DECISIONS][rec];

// ---------- pure ----------
test('plan per status: sent → resend, expired → replace (void + new + issue), draft → issue; signed / never issued refused for void', () => {
  assert.deepEqual(planFor('resend', row(ACME)), { plan: 'resend' });
  assert.deepEqual(planFor('resend', row(BOLT)), { plan: 'replace' });
  assert.deepEqual(planFor('resend', row(DRAFTC)), { plan: 'issue' });
  assert.deepEqual(planFor('void', row(ACME)), { plan: 'void' });
  assert.deepEqual(planFor('change', row(ACME)), { plan: 'change' });
  for (const m of ['resend', 'void', 'change'] as const) assert.match((planFor(m, row(DONE)) as any).refuse, /already signed/);
  assert.match((planFor('void', row(DRAFTC)) as any).refuse, /never issued/);
  assert.match((planFor('resend', { ...row(BOLT), type: '' }) as any).refuse, /uploaded PDF/);
  assert.match((planFor('void', { ...row(ACME), action: 'Void' }) as any).refuse, /action waiting/);
  assert.match((planFor('resend', { ...row(DRAFTC), prepared: false }) as any).refuse, /not prepared/);
});

test('find: the signer email exactly, else the client / deal name; several = several (Cole asks)', () => {
  const rows = Object.keys(tables[CONTRACTS_TABLE]).map(row);
  assert.deepEqual(matchContracts(rows, 'SAM@boltplumbing.com').map((r) => r.id), [BOLT]);
  assert.deepEqual(matchContracts(rows, 'acme').map((r) => r.id).sort(), [ACME, ACME2].sort());
  assert.deepEqual(matchContracts(rows, 'Bolt Plumbing LLC').map((r) => r.id), [BOLT]);
  assert.deepEqual(matchContracts(rows, 'nobody@x.com'), []);
  assert.deepEqual(matchContracts(rows, ''), []);
});

test('change: the row read back as the draft form, the changes checked by validateDraft, one "Changed:" line per field', () => {
  const old = draftFromRow(tables[CONTRACTS_TABLE][ACME]);
  assert.equal(old.dealType, 'retainer'); assert.equal(old.monthly, 1500); assert.equal(old.signerEmail, 'pat@acmeroofing.com');
  assert.deepEqual(validateDraft(old, TODAY).errors, [], 'the row as it is passes the draft checks');
  const v = applyChanges(old, { monthly: 2000, startDate: '2026-12-15' }, TODAY);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(changedLines(old, v.draft), ['Changed: Monthly fee: $1,500 → $2,000', 'Changed: Start date: 2026-12-01 → 2026-12-15']);
  assert.match(applyChanges(old, { startDate: '2026-08-01' }, TODAY).errors.join(' '), /more than 60 days ago/);
  // The reviser's text values become typed changes.
  assert.deepEqual(contractChangesFrom([{ field: 'monthly', value: '$2,500' }, { field: 'linkedin', value: 'yes' }, { field: 'initialFee', value: 'none' }, { field: 'scopeKeys', value: 'cold_email, lead_lists' }]),
    { monthly: 2500, linkedin: true, initialFee: null, scopeKeys: ['cold_email', 'lead_lists'] });
});

test('the card: client, signer + email, contract title, current status, exactly what ✅ writes; Test contracts say Test', () => {
  const f = contractCardFields({ mode: 'resend', plan: 'resend', row: row(ACME), agent: 'Cole', why: 'they lost the email' });
  assert.equal(f[DF.action], 'Resend Contract');
  assert.equal(f[DF.title], 'Resend contract: Acme Roofing');
  const checked = String(f[DF.checked]);
  for (const s of ['Client: Acme Roofing (Acme Roofing LLC)', 'Signer: Pat Doe <pat@acmeroofing.com>', 'Contract: Acme Roofing – Dulcy Media agreement', 'Current status: sent (sent 2026-11-20)']) assert.ok(checked.includes(s), s);
  assert.match(String(f[DF.fix]), /^On ✅: Dulcy Sign resends .* Action = "Resend invitation"/);
  assert.equal(JSON.parse(String(f[DF.actionInput])).contractRec, ACME);
  const t = contractCardFields({ mode: 'void', plan: 'void', row: row(TESTC), agent: 'Cole' });
  assert.equal(t[DF.title], 'Void contract (Test): Test Co');
  assert.match(String(t[DF.checked]), /^TEST contract/);
  assert.match(String(t[DF.fix]), /Action = "Void"/);
  const x = contractCardFields({ mode: 'resend', plan: 'replace', row: row(BOLT), agent: 'Cole' });
  assert.match(String(x[DF.fix]), /it is expired[\s\S]*1\. Void the old contract[\s\S]*2\. Make a new contract with the SAME terms[\s\S]*Create draft[\s\S]*3\.[\s\S]*Issue invitation/);
  // Never auto-approved; the stages exist; Cole's guide never says he can't.
  for (const a of Object.values(CONTRACT_ACTIONS)) { assert.ok(HOLD_ACTIONS[a]); assert.ok(holdReason({ action: a, pile: 'Sales' as any, title: 'x', fix: 'x', isReply: false })); }
  assert.ok(STAGES[CONTRACT_KIND] && STAGES[ISSUE_KIND]);
  assert.deepEqual(CONTRACT_TOOL_NAMES, ['resend_contract', 'void_contract', 'change_and_resend_contract']);
  assert.match(contractGuide(), /You CAN resend a contract, void \(take out\) a contract, and change a contract/);
});

test('guard: Status / Contract ID / PDF never; Action and Review Status only with an approved card\'s allow-list; the draft form writes neither', async () => {
  for (const k of [STATUS_F, CONTRACT_ID_F, PDF_F]) assert.match(String(contractWriteProblem({ [k]: 'x' }, { action: ['Void'], review: true })), /never written by HQ/);
  assert.match(String(contractWriteProblem({ [ACTION_F]: 'Void' })), /only by an approved contract card/);
  assert.match(String(contractWriteProblem({ [REVIEW_F]: APPROVED_TO_SEND })), /only by an approved contract card/);
  assert.match(String(contractWriteProblem({ [ACTION_F]: 'Issue invitation' }, { action: ['Void'] })), /never by this card/);
  assert.equal(contractWriteProblem({ [ACTION_F]: 'Void' }, { action: ['Void'] }), null);
  assert.equal(contractWriteProblem({ [REVIEW_F]: APPROVED_TO_SEND, [ACTION_F]: 'Resend invitation' }, { action: ['Resend invitation'], review: true }), null);
  assert.match(String(contractWriteProblem({ [REVIEW_F]: 'Needs review' }, { review: true })), /only as "Approved to send"/);
  const fields = contractFields(draftFromRow(tables[CONTRACTS_TABLE][ACME]), { deal: { closeLead: '', client: null, agreements: [] }, by: 'Alex', today: TODAY, missing: [] });
  for (const k of HQ_NEVER_WRITE) assert.ok(!(k in fields), k);
  // A forged grant (not minted by an approved card) writes nothing.
  const forged: ContractGrant = Object.freeze({ card: 'recDecFake0000001', mode: 'void', plan: 'void', recs: [ACME] });
  await assert.rejects(writeContract(mem as any, forged, ACME, { [ACTION_F]: 'Void' }), /no approved contract card/);
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], undefined);
  // Run Change cards can't write them either.
  _resetLookupSchema();
  const deps = { at: { list: async () => [] }, knowledgeDir: REPO, workspace: async () => ({ teamId: 1, client: 'x' }), jobKinds: Object.keys(STAGES) } as any;
  await assert.rejects(checkSteps([{ system: 'airtable', op: 'update', table: 'contracts', record_id: ACME, fields: { Action: 'Resend invitation' } }], deps), /Action is written only by an approved contract card/);
  await assert.rejects(checkSteps([{ system: 'airtable', op: 'update', table: 'contracts', record_id: ACME, fields: { Status: 'voided' } }], deps), /Status|computed|never/);
});

// ---------- the chat tools (no Airtable write but the card) ----------
test('resend_contract: ONE card, the contract untouched; Test labelled; several matches = ask Alex, no card; Cole in Alex\'s own chat only', async () => {
  const before = JSON.stringify(tables[CONTRACTS_TABLE]);
  const r = await runContractTool(ctx(), 'resend_contract', { find: 'sam@boltplumbing.com', why: 'it expired' });
  assert.equal(cards().length, 1);
  assert.equal(r.card, cards()[0][0]);
  assert.equal((r.data as any).plan, 'replace');
  assert.equal(card(r.card!)[DF.action], 'Resend Contract');
  assert.equal(JSON.stringify(tables[CONTRACTS_TABLE]), before, 'nothing written to Contracts');
  const t = await runContractTool(ctx(), 'void_contract', { find: 'qa@dulcy.io' });
  assert.match(String(card(t.card!)[DF.title]), /^Void contract \(Test\): Test Co$/);
  // Ambiguous: both Acme contracts can be resent → asks, no card.
  const n = cards().length;
  const a = await runContractTool(ctx(), 'resend_contract', { find: 'Acme Roofing' });
  assert.equal(a.card, undefined); assert.equal(cards().length, n);
  assert.match((a.data as any).ask_alex, /2 contracts match .*Never guess/);
  assert.deepEqual((a.data as any).candidates.map((c: any) => c.contract).sort(), [ACME, ACME2].sort());
  // Alex picks one: the card is for that one.
  const p = await runContractTool(ctx(), 'resend_contract', { find: 'Acme Roofing', contract: ACME2 });
  assert.equal(JSON.parse(String(card(p.card!)[DF.actionInput])).contractRec, ACME2);
  // Signed: no card, the reason.
  const s = await runContractTool(ctx(), 'void_contract', { find: 'ceo@signed.com' });
  assert.equal(s.card, undefined); assert.match((s.data as any).why_not[0], /already signed/);
  for (const bad of [{ owner: false }, { asked: true }, { agent: 'Ada' }]) await assert.rejects(runContractTool(ctx(bad), 'void_contract', { find: 'qa@dulcy.io' }), /Cole in Alex's own chat only/);
  await assert.rejects(runContractTool(ctx(), 'resend_contract', { find: 'nobody@nowhere.com' }), /no contract matches/);
});

test('change_and_resend_contract: "Changed:" lines vs the old contract; invalid or empty changes = no card', async () => {
  const r = await runContractTool(ctx(), 'change_and_resend_contract', { find: 'Bolt Plumbing', changes: { monthly: 2000, startDate: '2026-12-15' }, why: 'make it 2k' });
  const f = card(r.card!);
  assert.equal(f[DF.action], 'Change and Resend Contract');
  assert.match(String(f[DF.issue]), /^Changed: Monthly fee: \$1,500 → \$2,000\nChanged: Start date: 2026-12-01 → 2026-12-15\nAlex asked: make it 2k$/);
  const input = JSON.parse(String(f[DF.actionInput]));
  assert.equal(input.newFields[DRAFT_F.fee], 2000);
  assert.equal(input.newFields[DRAFT_F.test], false);
  assert.deepEqual(input.newFields[KF.template], ['recTplFake0000001'], 'the template and Dulcy signer carry over');
  for (const k of HQ_NEVER_WRITE) assert.ok(!(k in input.newFields), k);
  const n = cards().length;
  await assert.rejects(runContractTool(ctx(), 'change_and_resend_contract', { find: 'Bolt Plumbing', changes: { startDate: '2026-01-01' } }), /don't pass the contract checks.*60 days/);
  await assert.rejects(runContractTool(ctx(), 'change_and_resend_contract', { find: 'Bolt Plumbing', changes: { monthly: 1500 } }), /exactly as it is/);
  await assert.rejects(runContractTool(ctx(), 'change_and_resend_contract', { find: 'Bolt Plumbing', changes: {} }), /say what to change/);
  assert.equal(cards().length, n);
});

// ---------- the ✅ (queue + worker) ----------
const cfg = (live = true): Config => ({ ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
  dryRun: true, liveStages: live ? [CONTRACT_KIND, ISSUE_KIND] : [], knowledgeDir: REPO, slackDecisionsOn: false, rileyOn: false });
async function settle(c: Config, id: number) {
  for (let i = 0; i < 6; i++) { await runOnce(db, c); const j = (await getJob(db, id))!; if (['succeeded', 'failed', 'needs_review'].includes(j.job.status)) return j; }
  return (await getJob(db, id))!;
}
async function approveAndQueue(rec: string, c: Config, by = 'Alex Woung') {
  if (by) { const d = await decide(mem as any, rec, 'approve', by, { canSeeMoney: true, db }); assert.equal(d.status, 200, d.error); }
  const input = JSON.parse(String(card(rec)[DF.actionInput]));
  return (await enqueue(db, { kind: CONTRACT_KIND, recordId: rec, input, requestId: `decision:${rec}`, dryRun: c.dryRun && !c.liveStages.includes(CONTRACT_KIND), maxAttempts: 2, deadlineMs: 600_000 })).job.id;
}

test('no write without ✅: a New card, an auto-approve, a member, a dry run, a changed status — nothing on the contract', { skip }, async () => {
  const c = cfg();
  const r = await runContractTool(ctx(), 'resend_contract', { find: 'pat@acmeroofing.com', contract: ACME });
  // Not approved: the job refuses.
  let j = await settle(c, Number(await approveAndQueue(r.card!, c, '')));
  assert.equal(j.job.status, 'failed'); assert.match(String(j.job.error), /not approved by Alex/);
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], undefined);
  // A member can't approve it; auto-approve's name never counts.
  assert.equal((await decide(mem as any, r.card!, 'approve', 'Josh', { canSeeMoney: false, db })).status, 403);
  Object.assign(card(r.card!), { [DF.status]: 'Approved', [DF.decidedBy]: 'Auto-approve (Alex)' });
  assert.equal(await approvedGrant(mem as any, r.card!, ACME), null);
  // The decisions loop starts the job only for Approved; with auto-approve's name the job still refuses.
  await db.query('TRUNCATE jobs, steps RESTART IDENTITY CASCADE');
  await decisionsTick(db, c, mem as any, { post: async () => ({ channel: 'C', ts: '1' }), reactions: async () => [], react: async () => undefined } as any);
  const q = (await db.query(`SELECT id, kind FROM jobs WHERE request_id=$1`, [`decision:${r.card}`])).rows[0];
  assert.equal(q.kind, CONTRACT_KIND, 'the ✅ starts cole.contract_action');
  j = await settle(c, Number(q.id));
  assert.equal(j.job.status, 'failed'); assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], undefined);
  // Dry run (not in LIVE_STAGES): says what it would do, writes nothing.
  await db.query('TRUNCATE jobs, steps RESTART IDENTITY CASCADE');
  const r2 = await runContractTool(ctx(), 'void_contract', { find: 'qa@dulcy.io' });
  j = await settle(cfg(false), Number(await approveAndQueue(r2.card!, cfg(false))));
  assert.equal(j.job.status, 'succeeded'); assert.match(String((j.job as any).result?.message), /^Dry run .* would void/);
  assert.equal(tables[CONTRACTS_TABLE][TESTC][ACTION_F], undefined);
  // Status changed since the card (signed meanwhile): nothing done.
  const r3 = await runContractTool(ctx(), 'void_contract', { find: 'Acme Roofing', contract: ACME });
  tables[CONTRACTS_TABLE][ACME][STATUS_F] = 'completed';
  j = await settle(c, Number(await approveAndQueue(r3.card!, c)));
  assert.equal(j.job.status, 'failed'); assert.match(String(j.job.error), /status changed from "sent" to "completed"/);
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], undefined);
});

test('✅ writes exactly the card\'s Action: resend → "Resend invitation", void → "Void", a prepared draft → "Issue invitation"', { skip }, async () => {
  const c = cfg();
  const r = await runContractTool(ctx(), 'resend_contract', { find: 'Acme Roofing', contract: ACME });
  let j = await settle(c, Number(await approveAndQueue(r.card!, c)));
  assert.equal(j.job.status, 'succeeded', String(j.job.error));
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], 'Resend invitation');
  assert.equal(tables[CONTRACTS_TABLE][ACME][STATUS_F], 'sent', 'Status is never written');
  const v = await runContractTool(ctx(), 'void_contract', { find: 'qa@dulcy.io' });
  j = await settle(c, Number(await approveAndQueue(v.card!, c)));
  assert.equal(j.job.status, 'succeeded', String(j.job.error));
  assert.deepEqual([tables[CONTRACTS_TABLE][TESTC][ACTION_F], tables[CONTRACTS_TABLE][TESTC][REVIEW_F]], ['Void', undefined]);
  const d = await runContractTool(ctx(), 'resend_contract', { find: 'jo@fresh.co' });
  j = await settle(c, Number(await approveAndQueue(d.card!, c)));
  assert.equal(j.job.status, 'succeeded', String(j.job.error));
  assert.deepEqual([tables[CONTRACTS_TABLE][DRAFTC][ACTION_F], tables[CONTRACTS_TABLE][DRAFTC][REVIEW_F]], ['Issue invitation', APPROVED_TO_SEND]);
  assert.equal(Object.keys(tables[CONTRACTS_TABLE]).length, 6, 'no new rows');
});

test('expired: ✅ voids the old one, makes a new row with the same terms (Create draft), and issues it once Dulcy Sign prepared it', { skip }, async () => {
  const c = cfg();
  const r = await runContractTool(ctx(), 'resend_contract', { find: 'sam@boltplumbing.com' });
  const j = await settle(c, Number(await approveAndQueue(r.card!, c)));
  assert.equal(j.job.status, 'succeeded', String(j.job.error));
  const neu = String((j.job as any).result?.newContract);
  assert.equal(tables[CONTRACTS_TABLE][BOLT][ACTION_F], 'Void');
  const n = tables[CONTRACTS_TABLE][neu];
  assert.equal(n[ACTION_F], 'Create draft'); assert.equal(n[REVIEW_F], APPROVED_TO_SEND);
  for (const k of [DRAFT_F.fee, DRAFT_F.signer, DRAFT_F.signerEmail, DRAFT_F.start, DRAFT_F.scope, KF.template, KF.dulcyEmail]) assert.deepEqual(n[k], tables[CONTRACTS_TABLE][BOLT][k], k);
  for (const k of [STATUS_F, CONTRACT_ID_F, PDF_F]) assert.equal(n[k], undefined, k);
  assert.match(String(n[DRAFT_F.notes]), new RegExp(`Same terms, remade in HQ on ${TODAY} from ${BOLT}`));
  // The issue job waits while Dulcy Sign prepares the new draft (the old one is expired: nobody can sign it meanwhile).
  const issue = (await db.query(`SELECT id FROM jobs WHERE kind=$1 AND request_id=$2`, [ISSUE_KIND, `contract-issue:${neu}`])).rows[0];
  assert.ok(issue, 'cole.contract_issue queued');
  const go = async () => { await db.query(`UPDATE jobs SET run_after=now() WHERE id=$1`, [issue.id]); await runOnce(db, c); return (await getJob(db, Number(issue.id)))!; };
  let k = await go();
  assert.equal(k.job.status, 'queued'); assert.match(String(k.job.progress), /waiting for Dulcy Sign to prepare/);
  Object.assign(tables[CONTRACTS_TABLE][BOLT], { [ACTION_F]: null, [STATUS_F]: 'voided' });
  k = await go();
  assert.match(String(k.job.progress), /waiting for Dulcy Sign to prepare/);
  assert.equal(n[ACTION_F], 'Create draft', 'not issued before it is prepared');
  Object.assign(n, { [ACTION_F]: null, [KF.snapshot]: JSON.stringify({ version: 2, preparationId: 'prep_9' }) });
  k = await go();
  assert.equal(k.job.status, 'succeeded', String(k.job.error));
  assert.deepEqual([n[ACTION_F], n[REVIEW_F]], ['Issue invitation', APPROVED_TO_SEND]);
  assert.match(String(card(r.card!)[DF.result]), new RegExp(`Asked Dulcy Sign to send the new contract ${neu}`));
  // The issue job never writes a row its card's job did not make.
  const forged = await enqueue(db, { kind: ISSUE_KIND, recordId: ACME, input: { card: r.card, oldRec: BOLT, newRec: ACME, voidOld: true }, requestId: 'x', dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  const f = await settle(c, Number(forged.job.id));
  assert.equal(f.job.status, 'failed'); assert.match(String(f.job.error), /was not made by card/);
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], undefined);
});

test('change: ✅ voids the old one, the new row has the changed terms; the old one signed meanwhile = the new one is not sent', { skip }, async () => {
  const c = cfg();
  const r = await runContractTool(ctx(), 'change_and_resend_contract', { find: 'Acme Roofing', contract: ACME, changes: { monthly: 2000 } });
  const j = await settle(c, Number(await approveAndQueue(r.card!, c)));
  assert.equal(j.job.status, 'succeeded', String(j.job.error));
  const neu = String((j.job as any).result?.newContract);
  assert.equal(tables[CONTRACTS_TABLE][ACME][ACTION_F], 'Void');
  assert.equal(tables[CONTRACTS_TABLE][neu][DRAFT_F.fee], 2000);
  assert.match(String(tables[CONTRACTS_TABLE][neu][DRAFT_F.notes]), /Changed terms, made in HQ/);
  // The old one was sent (it could still be signed): the new one waits for the void.
  const issue = (await db.query(`SELECT id FROM jobs WHERE kind=$1`, [ISSUE_KIND])).rows[0];
  Object.assign(tables[CONTRACTS_TABLE][neu], { [ACTION_F]: null, [KF.snapshot]: JSON.stringify({ version: 2, preparationId: 'prep_7' }) });
  await db.query(`UPDATE jobs SET run_after=now() WHERE id=$1`, [issue.id]); await runOnce(db, c);
  assert.match(String((await getJob(db, Number(issue.id)))!.job.progress), /waiting for Dulcy Sign to void recCtrAcme0000001/);
  assert.equal(tables[CONTRACTS_TABLE][neu][ACTION_F], null, 'not issued while the old one can still be signed');
  Object.assign(tables[CONTRACTS_TABLE][ACME], { [ACTION_F]: null, [STATUS_F]: 'completed' });
  await db.query(`UPDATE jobs SET run_after=now() WHERE id=$1`, [issue.id]);
  const k = await settle(c, Number(issue.id));
  assert.equal(k.job.status, 'failed'); assert.match(String(k.job.error), /was signed \(completed\) before the new one went out/);
  assert.equal(tables[CONTRACTS_TABLE][neu][ACTION_F], null, 'not issued');
});

// ---------- Reject and Request changes: like every other card ----------
test('Reject = nothing written; Request changes locks the card, Cole rebuilds it from the notes ("Changed: …") on the SAME card (Alex 2026-12-07)', { skip }, async () => {
  const { requestChanges } = await import('../src/hq/decisionFeedback.js');
  const { revisionTick } = await import('../src/hq/cardRevise.js');
  const c = { ...cfg(), anthropicApiKey: 'sk-test' };
  const ALEX = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  // Reject: closed, the contract untouched.
  const x = await runContractTool(ctx(), 'void_contract', { find: 'qa@dulcy.io' });
  assert.equal((await decide(mem as any, x.card!, 'reject', 'Alex', { canSeeMoney: true, db })).status, 200);
  assert.equal(card(x.card!)[DF.status], 'Rejected'); assert.equal(tables[CONTRACTS_TABLE][TESTC][ACTION_F], undefined);
  // Request changes: owner only, locks (no Approve meanwhile), one small Claude call, the same card is rebuilt.
  const r = await runContractTool(ctx(), 'resend_contract', { find: 'sam@boltplumbing.com' });
  const old = r.card!;
  assert.equal((await requestChanges({ at: mem as any, db, cfg: c, user: { ...ALEX, role: 'member' } as any, owner: false }, old, { text: 'make it 2000 a month' })).status, 403);
  const q = await requestChanges({ at: mem as any, db, cfg: c, user: ALEX as any, owner: true }, old, { text: 'make it 2000 a month' });
  assert.deepEqual([q.status, q.routed, q.locked, q.closed], [200, 'revise', true, false]);
  assert.equal((await decide(mem as any, old, 'approve', 'Alex', { canSeeMoney: true, db })).status, 409, 'locked: no Approve');
  const calls: string[] = [];
  const ask = (async (_s: unknown, _system: string, user: string) => { calls.push(user); return { mode: 'change', changes: [{ field: 'monthly', value: '2000' }], changed: 'monthly $1,500 → $2,000', cant: '' }; }) as any;
  assert.deepEqual(await revisionTick({ db, cfg: c, at: mem as any, ask }), { done: 1, ended: 0, waiting: 0 });
  assert.match(calls[0], /Mode: resend[\s\S]*Monthly fee: \$1,500[\s\S]*Alex's notes:\nmake it 2000 a month/);
  const neu = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec=$1`, [old])).rows[0].revised_to as string;
  assert.equal(neu, old, 'the same card');
  assert.equal(card(neu)[DF.action], 'Change and Resend Contract');
  assert.match(String(card(neu)[DF.issue]), /^Changed: monthly \$1,500 → \$2,000\nChanged: Monthly fee: \$1,500 → \$2,000/);
  assert.match(String(card(neu)[DF.details]), new RegExp(`Revises: ${old}`));
  assert.equal(JSON.parse(String(card(neu)[DF.actionInput])).contractRec, BOLT, 'same contract');
  assert.equal(card(old)[DF.status], 'New', 'still waiting on Alex, not rejected');
  assert.equal(tables[CONTRACTS_TABLE][BOLT][ACTION_F], undefined, 'nothing written before an Approve');
});
