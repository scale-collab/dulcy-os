// Agents work like employees (Alex 2026-11-30): safe writes from chat (logged, undoable; sending / spending / deleting /
// client-facing / launching stay behind a card), Ledger's Wise payroll (card → one tap → one payment, never twice), the
// "Talk like Alex" voice in every agent's prompt, and Cole's Gmail switch-over catch-up. Fakes only: a fake Airtable, a
// fake Wise payer / fetch, a fake Gmail and model. No live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { TASKS, TF, _resetClientCache } from '../src/hq/tasks.js';
import { MF, PORTAL_USERS, PU, _resetMyTasksCache } from '../src/hq/myTasks.js';
import { CLIENTS_TABLE, WRITE_TOOLS, WRITE_TOOL_NAMES, runWriteTool, writesGuide, type WriteCtx } from '../src/hq/chatWrites.js';
import { upsertAgentTask } from '../src/hq/agentTasks.js';
import { ledgerPayrollWatch, payrollMissing, scheduledToday, wisePayer, WiseError, _setWiseFetch, type WisePayer, type WiseSend } from '../src/hq/payroll.js';
import { sendDraft, sendView, cancelDraft } from '../src/hq/chatSend.js';
import { BANNED_PHRASES, NO_FLUFF, VOICE_FILE, alexVoice, fluffHits } from '../src/agents/alexVoice.js';
import { gmailDraftSystem, gmailWatch, CATCH_UP_STATE, type GmailBrain, type GmailReader } from '../src/hq/gmailWatch.js';
import { slackJudgeSystem } from '../src/hq/slackWatch.js';
import { coleDraftSystem } from '../src/hq/agentWatch.js';
import { sharedKnowledge } from '../src/agents/sean.js';
import { siennaSystem } from '../src/agents/sienna.js';
import { scribeSystem } from '../src/agents/scribe.js';
import { plannerSystem } from '../src/agents/campaignPlan.js';
import { markSeen, setWatchState } from '../src/hq/watches.js';
import type { GmailMsg } from '../src/hq/gmail.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db;
let ownerId = 0, memberId = 0;
// Monday 2026-11-30, 12:00 New York.
const NOW = new Date('2026-11-30T17:00:00Z');

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, closeApiKey: undefined, ...over };
}

// ---------- a fake Airtable: Tasks, Portal Users, clients (Workspace IDs), comments, Activity Log ----------
const ALEX_REC = 'recALEX0000000001', JOSH_REC = 'recJOSH0000000001';
const row = (name: string, due: string, who: string[], extra: Record<string, unknown> = {}) => ({ [TF.name]: name, [TF.due]: due, [TF.status]: 'In Progress', [TF.stage]: 'Planning', [MF.assignee]: who, [MF.created]: '2026-11-20', ...extra });
function fakeAt(rows: Record<string, Record<string, unknown>>) {
  const writes: { table: string; id: string; fields: Record<string, unknown> }[] = [];
  const comments: { table: string; rec: string; text: string; id: string }[] = [];
  const deleted: string[] = [];
  const creates: { table: string; fields: Record<string, unknown> }[] = [];
  const clients = [{ id: 'recCLIENTACME0001', fields: { Name: 'Acme Co', Status: 'Active' } }, { id: 'recCLIENTBETA0001', fields: { Name: 'Beta Labs', Status: 'Active' } }];
  return {
    rows, writes, comments, deleted, creates,
    async list(table: string, formula = '') {
      if (table === PORTAL_USERS) return [{ id: ALEX_REC, fields: { [PU.name]: 'Alexander Woung', [PU.email]: 'alex@dulcy.io' } }, { id: JOSH_REC, fields: { [PU.name]: 'Joshua Soriano', [PU.email]: 'joshua@dulcy.io' } }];
      if (table === TASKS) return Object.entries(rows).filter(([, f]) => f[TF.status] !== 'Done').map(([id, fields]) => ({ id, fields: { ...fields } }));
      if (table === CLIENTS_TABLE) {
        if (/RECORD_ID/.test(formula)) return clients.filter((r) => formula.includes(r.id));
        const m = /FIND\('([^']*)'/.exec(formula);
        return m ? clients.filter((r) => r.fields.Name.toLowerCase().includes(m[1])) : clients;
      }
      return [];
    },
    async get(table: string, id: string) { return table === TASKS && rows[id] ? { id, fields: { ...rows[id] } } : null; },
    async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ table, id, fields }); Object.assign(rows[id], fields); },
    async comment(table: string, rec: string, text: string) { const id = `com${String(comments.length + 1).padStart(14, '0')}`; comments.push({ table, rec, text, id }); return id; },
    async deleteComment(_t: string, _r: string, id: string) { deleted.push(id); },
    async create(table: string, fields: Record<string, unknown>) { creates.push({ table, fields }); return 'recNEWNEWNEWNEW01'; },
  };
}
const OWNER = () => ({ id: ownerId, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const });
const MEMBER = () => ({ id: memberId, email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const });

before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { _setWiseFetch(undefined); if (!skip) await db.end(); });
beforeEach(async () => {
  _resetMyTasksCache(); _resetClientCache();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_agent_writes, hq_payroll_runs, hq_agent_tasks, hq_push_seen, hq_watch_state, hq_gmail RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id);
  memberId = Number((await db.query(`SELECT id FROM hq_users WHERE role='member'`)).rows[0].id);
});

// ======================= 1. safe writes =======================
test('safe writes: the tools only do routine internal writes; nothing sends, pays, deletes, launches or pauses', () => {
  assert.deepEqual(WRITE_TOOL_NAMES, ['update_pm_task', 'update_my_task', 'add_note', 'close_duplicate_alert', 'undo_write']);
  for (const t of WRITE_TOOLS) assert.doesNotMatch(`${t.name} ${JSON.stringify(t.input_schema)}`, /send|pay(?!roll)|delete|launch|pause|spend|purchase|approve/i, t.name);
  assert.deepEqual((WRITE_TOOLS[0].input_schema.properties.action as any).enum, ['done', 'snooze', 'reassign'], 'a PM task: done / snooze / reassign only');
  const g = writesGuide(true, true);
  assert.match(g, /Never answer "I can only read"/);
  assert.match(g, /Sending, spending money or credits, deleting, changing a client-facing record, launching or pausing: never from these tools\. Post or name ONE card/);
  assert.match(writesGuide(false, true), /not here/);
});

test('Ledger, asked "I already submitted payroll, mark those tasks complete": marks both copies done in Airtable, logged, then undo', { skip }, async () => {
  const at = fakeAt({
    recT0000000000001: row('Submit Payroll', '2026-11-30', [ALEX_REC]),
    recT0000000000002: row('Submit Payroll', '2026-11-30', [ALEX_REC]),
    recT0000000000003: row('Prepare slides', '2026-11-30', [ALEX_REC]),
  });
  const seen: { stable: string[]; tools: string[] }[] = [];
  const script: any[] = [
    { content: [{ type: 'tool_use', id: 'w1', name: 'update_pm_task', input: { action: 'done', search: 'payroll' } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done: marked 2 "Submit Payroll" tasks complete in Airtable.\nSources: Airtable Tasks' }], stop_reason: 'end_turn' },
  ];
  const model: ChatModel = async (stable, _v, _m, tools) => { seen.push({ stable, tools: tools.map((t) => t.name) }); return script.shift(); };
  const r = await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Ledger', message: 'I already submitted payroll, mark those tasks complete' });
  for (const n of WRITE_TOOL_NAMES) assert.ok(seen[0].tools.includes(n), n);
  assert.ok(!seen[0].tools.includes('draft_email'), 'Ledger has no send tool');
  assert.doesNotMatch(seen[0].stable[0], /From chat you cannot send, launch, pause, spend credits, delete or change anything/);
  assert.match(seen[0].stable[0], /Routine internal work you DO yourself/);
  assert.deepEqual(at.writes, [
    { table: TASKS, id: 'recT0000000000001', fields: { [TF.status]: 'Done' } },
    { table: TASKS, id: 'recT0000000000002', fields: { [TF.status]: 'Done' } },
  ]);
  assert.equal(r.reply.tools[0].note, '2 PM tasks marked done');
  const log = (await db.query(`SELECT id, agent, user_id, by_name, thread_id, action, target, label, before FROM hq_agent_writes ORDER BY id`)).rows;
  assert.equal(log.length, 2);
  assert.deepEqual([log[0].agent, Number(log[0].user_id), log[0].by_name, Number(log[0].thread_id), log[0].action, log[0].target, log[0].label],
    ['Ledger', ownerId, 'Alex', r.threadId, 'pm_task_done', `airtable:${TASKS}/recT0000000000001`, 'Submit Payroll']);
  assert.deepEqual(log[0].before, { [TF.status]: 'In Progress' });
  assert.equal(at.creates.filter((c) => c.table === 'tbl4DK6tEuy2ZEmbP').length, 2, 'one Activity Log row per write');

  // "Undo that" → the old status is back.
  const undo: any[] = [{ content: [{ type: 'tool_use', id: 'u1', name: 'undo_write', input: { write_id: Number(log[1].id) } }], stop_reason: 'tool_use' }, { content: [{ type: 'text', text: 'Undone.' }], stop_reason: 'end_turn' }];
  await chatTurn({ db, cfg: cfg(), at: at as any, model: async () => undo.shift(), user: OWNER() }, { agent: 'Ledger', message: 'undo the second one', threadId: r.threadId });
  assert.deepEqual(at.writes.at(-1), { table: TASKS, id: 'recT0000000000002', fields: { [TF.status]: 'In Progress' } });
  assert.ok((await db.query(`SELECT undone_at FROM hq_agent_writes WHERE id=$1`, [log[1].id])).rows[0].undone_at);
  await assert.rejects(runWriteTool({ db, at: at as any, cfg: cfg(), user: OWNER(), agent: 'Ledger', threadId: r.threadId }, 'undo_write', { write_id: Number(log[1].id) }), /already undone/);
});

test('safe writes vs card: asked agents and phone calls get no write tools; members only their own tasks; no reassign / alerts for members', { skip }, async () => {
  const at = fakeAt({
    recT0000000000001: row('Prepare slides', '2026-11-30', [ALEX_REC]),
    recT0000000000002: row('Josh: call list', '2026-11-30', [JOSH_REC]),
  });
  const tools: string[][] = [];
  const model: ChatModel = async (_s, _v, _m, t) => { tools.push(t.map((x) => x.name)); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Atlas', message: 'q', askedBy: 'Ada' });
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Atlas', message: 'q', phone: 'PHONE CALL' });
  assert.ok(tools.every((t) => !t.some((n) => WRITE_TOOL_NAMES.includes(n))), 'no writes for an asked agent or on the phone');
  // Voice works like typed chat: the same safe write tools.
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Ledger', message: 'mark payroll done', voice: true });
  assert.ok(WRITE_TOOL_NAMES.every((n) => tools.at(-1)!.includes(n)), 'voice gets the safe write tools');

  const josh: WriteCtx = { db, at: at as any, cfg: cfg(), user: MEMBER(), agent: 'Echo', threadId: 1, now: NOW };
  const r = await runWriteTool(josh, 'update_pm_task', { action: 'snooze', task_ids: ['recT0000000000002'] });
  assert.match(r.note, /1 PM task snoozed/);
  assert.deepEqual(at.writes.at(-1), { table: TASKS, id: 'recT0000000000002', fields: { [TF.due]: '2026-12-01' } });
  await assert.rejects(runWriteTool(josh, 'update_pm_task', { action: 'done', task_ids: ['recT0000000000001'] }), /not assigned to you/);
  await assert.rejects(runWriteTool(josh, 'update_pm_task', { action: 'reassign', task_ids: ['recT0000000000002'], assignee: 'Alexander' }), /only the owner can reassign/);
  await assert.rejects(runWriteTool(josh, 'close_duplicate_alert', { task_id: 'recT0000000000001', duplicate_of: 'recT0000000000002' }), /owner/);
  await assert.rejects(runWriteTool({ ...josh, user: OWNER() }, 'update_pm_task', { action: 'delete', task_ids: ['recT0000000000001'] }), /done, snooze or reassign/);
  await assert.rejects(runWriteTool({ ...josh, user: OWNER() }, 'update_pm_task', { action: 'snooze', task_ids: ['recT0000000000001'], until: '2027-06-01' }), /at most 60 days/);
  // The owner reassigns.
  const re = await runWriteTool({ ...josh, user: OWNER(), agent: 'Ada' }, 'update_pm_task', { action: 'reassign', task_ids: ['recT0000000000001'], assignee: 'Josh' });
  assert.match(re.note, /reassigned/);
  assert.deepEqual(at.writes.at(-1)!.fields, { [MF.assignee]: [JOSH_REC] });
});

test('safe writes: own HQ task only; a note is an Airtable comment (no field change), undone by deleting it; a duplicate alert is closed against an open twin', { skip }, async () => {
  const at = fakeAt({
    recT0000000000001: row('Increasing Bounce Rate - [Acme] Accountants', '2026-11-29', [ALEX_REC]),
    recT0000000000002: row('Increasing Bounce Rate - [Acme] Accountants', '2026-11-30', [ALEX_REC]),
    recT0000000000003: row('Increasing Bounce Rate - [Beta] Lawyers', '2026-11-30', [ALEX_REC]),
    recT0000000000004: row('Prepare slides', '2026-11-30', [ALEX_REC]),
    recT0000000000005: row('Prepare slides', '2026-11-30', [ALEX_REC]),
  });
  const c: WriteCtx = { db, at: at as any, cfg: cfg(), user: OWNER(), agent: 'Atlas', threadId: 7 };
  // Own HQ task.
  const mine = await upsertAgentTask(db, { agent: 'Atlas', key: 'plan-next:acme', title: 'Plan Acme next campaign', note: 'Reading the stats' });
  const theirs = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:1', title: 'Fix the n8n sync' });
  assert.ok(!('error' in mine) && !('error' in theirs));
  const u = await runWriteTool(c, 'update_my_task', { task_id: (mine as any).id, status: 'in_progress', note: 'Copy with Scribe', progress: { step: 2, total: 4, label: 'copy' } });
  assert.match(u.note, /updated/);
  let t = (await db.query(`SELECT status, progress_note, progress_step FROM hq_agent_tasks WHERE id=$1`, [(mine as any).id])).rows[0];
  assert.deepEqual([t.status, t.progress_note, t.progress_step], ['in_progress', 'Copy with Scribe', 2]);
  await assert.rejects(runWriteTool(c, 'update_my_task', { task_id: (theirs as any).id, status: 'done' }), /Riley's, not yours/);
  await runWriteTool(c, 'undo_write', { write_id: (u.data as any).write });
  t = (await db.query(`SELECT status, progress_note, progress_total FROM hq_agent_tasks WHERE id=$1`, [(mine as any).id])).rows[0];
  assert.deepEqual([t.status, t.progress_note, t.progress_total], ['open', 'Reading the stats', null], 'undo restores the task');

  // Note on a client: a comment, never a field write.
  const before = at.writes.length;
  const n = await runWriteTool(c, 'add_note', { kind: 'client', name: 'acme', note: 'Wants weekly numbers on Mondays.' });
  assert.equal(at.writes.length, before, 'no field changed');
  assert.deepEqual([at.comments[0].table, at.comments[0].rec, at.comments[0].text], [CLIENTS_TABLE, 'recCLIENTACME0001', '[Atlas via HQ, for Alex] Wants weekly numbers on Mondays.']);
  await assert.rejects(runWriteTool(c, 'add_note', { kind: 'client', name: 'zzz', note: 'x y' }), /no client named/);
  await runWriteTool(c, 'undo_write', { write_id: (n.data as any).write });
  assert.deepEqual(at.deleted, [at.comments[0].id]);

  // Duplicate alert: same name, both open, an agent alert.
  const d = await runWriteTool(c, 'close_duplicate_alert', { task_id: 'recT0000000000002', duplicate_of: 'recT0000000000001' });
  assert.match(d.note, /duplicate alert closed/);
  assert.equal(at.rows.recT0000000000002[TF.status], 'Done');
  assert.match(String(at.rows.recT0000000000002[TF.notes]), /Closed as a duplicate of recT0000000000001 by Atlas/);
  await assert.rejects(runWriteTool(c, 'close_duplicate_alert', { task_id: 'recT0000000000003', duplicate_of: 'recT0000000000001' }), /not the same alert/);
  await assert.rejects(runWriteTool(c, 'close_duplicate_alert', { task_id: 'recT0000000000005', duplicate_of: 'recT0000000000004' }), /not an agent alert/);
  await assert.rejects(runWriteTool(c, 'close_duplicate_alert', { task_id: 'recT0000000000001', duplicate_of: 'recT0000000000002' }), /is done/);
  const n2 = (await db.query(`SELECT count(*)::int AS n FROM hq_agent_writes`)).rows[0].n;
  assert.equal(n2, 3, 'every write logged (task update, note, alert)');
});

// ======================= 2. Wise payroll =======================
const PAYCFG = (over: Partial<Config> = {}) => cfg({ wiseApiToken: 'wise-secret-token', wisePayrollRecipientId: '12345678', payrollAmount: 200, payrollCurrency: 'USD', payrollEveryDays: 14, payrollOn: true, ...over });
function fakePayer(fail: (n: number) => Error | null = () => null): WisePayer & { sends: WiseSend[] } {
  const sends: WiseSend[] = [];
  return {
    sends,
    async recipientName() { return 'Joshua Soriano'; },
    async send(x) {
      sends.push(x);
      await new Promise((r) => setTimeout(r, 20));
      const e = fail(sends.length);
      if (e) throw e;
      return { profileId: 'P1', quoteId: 'q-1', transferId: `T${sends.length}`, sourceAmount: x.amount, sourceCurrency: x.currency, targetAmount: 11_500, targetCurrency: 'PHP', fee: 1.2, transferStatus: 'incoming_payment_waiting', funded: true, fundingStatus: 'COMPLETED' };
    },
  };
}

test('payroll (pure): what is missing; the 14-day schedule', () => {
  assert.deepEqual(payrollMissing(PAYCFG({ wiseApiToken: undefined })), ['WISE_API_TOKEN']);
  assert.deepEqual(payrollMissing(PAYCFG({ wiseApiToken: undefined, wisePayrollRecipientId: undefined })), ['WISE_API_TOKEN', 'WISE_PAYROLL_RECIPIENT_ID']);
  assert.deepEqual(payrollMissing(PAYCFG()), []);
  const c = { payrollFirstDate: '2026-11-30', payrollEveryDays: 14 };
  assert.deepEqual(['2026-11-30', '2026-12-13', '2026-12-14', '2026-12-28', '2026-11-16'].map((d) => scheduledToday(c, d)), [true, false, true, true, false]);
  const env = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', WISE_API_TOKEN: ' tok ', WISE_PAYROLL_RECIPIENT_ID: '987', PAYROLL_FIRST_DATE: '2026-11-30' } as NodeJS.ProcessEnv);
  assert.deepEqual([env.wiseApiToken, env.wisePayrollRecipientId, env.payrollAmount, env.payrollCurrency, env.payrollEveryDays, env.payrollOn, env.wiseApiUrl], ['tok', '987', 200, 'USD', 14, true, 'https://api.wise.com']);
});

test('payroll: one card on the due date; without the token it says what is missing and the tap changes nothing; with it one tap pays once (a double tap never pays twice), then the PM task is done', { skip }, async () => {
  const at = fakeAt({
    recT0000000000001: row('Submit Payroll', '2026-11-30', [ALEX_REC]),
    recT0000000000002: row('Submit Payroll', '2026-11-30', [ALEX_REC]),
    recT0000000000003: row('Prepare slides', '2026-11-30', [ALEX_REC]),
  });
  const payer = fakePayer();
  const noToken = PAYCFG({ wiseApiToken: undefined });
  assert.equal(await ledgerPayrollWatch(db, noToken, at as any, new Date('2026-11-30T11:00:00Z'), { payer }), '', '6 AM New York: not yet');
  assert.equal(await ledgerPayrollWatch(db, noToken, at as any, NOW, { payer }), '2026-11-30');
  _resetMyTasksCache();
  assert.equal(await ledgerPayrollWatch(db, noToken, at as any, new Date('2026-11-30T19:00:00Z'), { payer }), '', 'one card per pay date');
  const cards = (await db.query(`SELECT id, status, payload, agent FROM hq_chat_sends WHERE channel='wise'`)).rows;
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].agent, cards[0].status, cards[0].payload.amount, cards[0].payload.currency, cards[0].payload.to, cards[0].payload.runDate, cards[0].payload.taskIds, cards[0].payload.missing],
    ['Ledger', 'draft', 200, 'USD', 'Joshua Soriano', '2026-11-30', ['recT0000000000001', 'recT0000000000002'], ['WISE_API_TOKEN']]);
  const msg = (await db.query(`SELECT text, tools, kind FROM hq_chat_messages WHERE author='Ledger'`)).rows[0];
  assert.match(msg.text, /^Payroll is due today \(Mon, Nov 30\): \*\*\$200 to Joshua Soriano\*\* via Wise\./);
  assert.match(msg.text, /Can't pay from here yet: set WISE_API_TOKEN on the server \(`read -s`, never in chat\)/);
  assert.match(msg.text, /mark "Submit Payroll" done in the PM tasks \(all 2 copies\)/);
  assert.deepEqual(msg.tools.map((t: any) => [t.name, t.card]), [['payroll_wise', `send:${cards[0].id}`]]);
  assert.equal(fluffHits(msg.text).length, 0, 'no fluff');
  const id = Number(cards[0].id);

  // No token: 400, nothing changes, nothing paid.
  const r0 = await sendDraft(db, noToken, id, 'Alex', {}, { payroll: { payer, at: at as any } });
  assert.equal(r0.status, 400);
  assert.match(r0.error!, /Can't pay yet: set WISE_API_TOKEN on the server/);
  assert.equal(payer.sends.length, 0);
  assert.equal((await sendView(db, id))!.status, 'draft');
  // The token is set later: the card shows nothing missing any more.
  assert.deepEqual(((await sendView(db, id, PAYCFG()))!.email as any).missing, []);

  // A double tap: one payment.
  const post: string[] = [];
  const deps = { payroll: { payer, at: at as any, post: (async (_db: any, _a: any, text: string) => { post.push(text); return [{ messageId: 1, threadId: 1, userId: ownerId }]; }) as any } };
  const [a, b] = await Promise.all([sendDraft(db, PAYCFG(), id, 'Alex', {}, deps), sendDraft(db, PAYCFG(), id, 'Alex', {}, deps)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(payer.sends.length, 1, 'paid once');
  assert.deepEqual([payer.sends[0].amount, payer.sends[0].currency, payer.sends[0].recipientId], [200, 'USD', '12345678']);
  const run = (await db.query(`SELECT status, transfer_id, receipt, paid_by, idempotency_key, tasks_done FROM hq_payroll_runs`)).rows[0];
  assert.deepEqual([run.status, run.transfer_id, run.paid_by, run.receipt.quoteId, run.tasks_done], ['paid', 'T1', 'Alex', 'q-1', ['recT0000000000001', 'recT0000000000002']]);
  assert.equal(payer.sends[0].idempotencyKey, run.idempotency_key, 'Wise gets the run\'s fixed key');
  assert.equal((await sendView(db, id))!.status, 'sent');
  assert.equal((await sendView(db, id))!.result, 'paid: Wise transfer #T1');
  assert.deepEqual(at.writes.map((w) => [w.id, w.fields[TF.status]]), [['recT0000000000001', 'Done'], ['recT0000000000002', 'Done']], 'Ledger marks the PM task done');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_writes WHERE agent='Ledger' AND action='pm_task_done'`)).rows[0].n, 2, 'logged');
  assert.match(post[0], /^Paid: \$200 to Joshua Soriano via Wise \(transfer #T1, they get 11,500 PHP\)\.\n- Marked "Submit Payroll" done in the PM tasks \(2 copies\)\./);
  // Tapping again: never a second payment.
  const again = await sendDraft(db, PAYCFG(), id, 'Alex', {}, deps);
  assert.equal(again.status, 409);
  assert.match(again.error!, /already paid/);
  assert.equal(payer.sends.length, 1);
  // The watch the same day again: no new card.
  _resetMyTasksCache();
  assert.equal(await ledgerPayrollWatch(db, PAYCFG(), at as any, new Date('2026-11-30T20:00:00Z'), { payer }), '');
});

test('payroll: a failed try before any transfer goes back to the card; a transfer made but not funded is never retried; Cancel cancels the run', { skip }, async () => {
  const c = PAYCFG({ payrollFirstDate: '2026-11-30' });
  const payer = fakePayer((n) => (n === 1 ? new WiseError('Wise said no (HTTP 422): insufficient balance') : n === 2 ? new WiseError('Wise did not fund the transfer (REJECTED)', 'T2') : null));
  assert.equal(await ledgerPayrollWatch(db, c, null, new Date('2026-12-14T15:00:00Z'), { payer }), '2026-12-14', 'from the schedule (no PM task)');
  const id = Number((await db.query(`SELECT id FROM hq_chat_sends WHERE channel='wise'`)).rows[0].id);
  const r1 = await sendDraft(db, c, id, 'Alex', {}, { payroll: { payer, at: null, post: (async () => []) as any } });
  assert.equal(r1.status, 502);
  assert.match(r1.error!, /insufficient balance/);
  let v = (await sendView(db, id))!;
  assert.deepEqual([v.status, v.result], ['draft', 'Last try did not pay: Wise said no (HTTP 422): insufficient balance']);
  assert.equal((await db.query(`SELECT status FROM hq_payroll_runs`)).rows[0].status, 'card');
  const r2 = await sendDraft(db, c, id, 'Alex', {}, { payroll: { payer, at: null, post: (async () => []) as any } });
  assert.equal(r2.status, 200);
  v = (await sendView(db, id))!;
  assert.equal(v.status, 'failed');
  assert.match(v.result, /Wise transfer #T2 was made but not funded/);
  assert.equal(payer.sends[0].idempotencyKey, payer.sends[1].idempotencyKey, 'the same key on the retry: Wise returns the same transfer');
  const r3 = await sendDraft(db, c, id, 'Alex', {}, { payroll: { payer, at: null } });
  assert.equal(r3.status, 409);
  assert.equal(payer.sends.length, 2, 'never a third try');
  // Next pay date: Cancel (Alex paid it himself).
  assert.equal(await ledgerPayrollWatch(db, c, null, new Date('2026-12-28T15:00:00Z'), { payer }), '2026-12-28');
  const id2 = Number((await db.query(`SELECT id FROM hq_chat_sends WHERE channel='wise' ORDER BY id DESC LIMIT 1`)).rows[0].id);
  assert.equal(await cancelDraft(db, id2, 'Alex'), true);
  assert.equal((await db.query(`SELECT status FROM hq_payroll_runs WHERE run_date='2026-12-28'`)).rows[0].status, 'cancelled');
  assert.equal((await sendDraft(db, c, id2, 'Alex', {}, { payroll: { payer, at: null } })).status, 409);
});

test('Wise client: quote → transfer with the idempotency key → fund from balance; the token only in the Authorization header', async () => {
  const calls: { method: string; url: string; auth: string; body: any }[] = [];
  _setWiseFetch((async (u: string, init: any) => {
    calls.push({ method: init.method, url: String(u), auth: init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
    const p = new URL(String(u)).pathname;
    const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
    if (p === '/v1/profiles') return json([{ id: 11, type: 'personal' }, { id: 22, type: 'business' }]);
    if (p === '/v1/accounts/12345678') return json({ id: 12345678, currency: 'PHP', accountHolderName: 'Joshua Soriano' });
    if (p === '/v3/profiles/22/quotes') return json({ id: 'quote-uuid', targetAmount: 11500, paymentOptions: [{ payIn: 'BALANCE', fee: { total: 1.2 } }] });
    if (p === '/v1/transfers') return init.body.includes('BAD') ? new Response(`{"error":"bad","echo":"wise-secret-token"}`, { status: 400 }) : json({ id: 555, status: 'incoming_payment_waiting', targetValue: 11500 });
    if (p === '/v3/profiles/22/transfers/555/payments') return json({ type: 'BALANCE', status: 'COMPLETED' });
    return json({}, 404);
  }) as any);
  const w = wisePayer(PAYCFG())!;
  assert.equal(await w.recipientName!('12345678'), 'Joshua Soriano');
  const r = await w.send({ amount: 200, currency: 'USD', recipientId: '12345678', reference: 'Dulcy payroll 2026-11-30', idempotencyKey: 'key-1' });
  assert.deepEqual([r.transferId, r.quoteId, r.targetAmount, r.targetCurrency, r.fee, r.funded], ['555', 'quote-uuid', 11500, 'PHP', 1.2, true]);
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), ['GET /v1/accounts/12345678', 'GET /v1/profiles', 'GET /v1/accounts/12345678', 'POST /v3/profiles/22/quotes', 'POST /v1/transfers', 'POST /v3/profiles/22/transfers/555/payments']);
  assert.ok(calls.every((c) => c.auth === 'Bearer wise-secret-token'));
  assert.deepEqual(calls[3].body, { sourceCurrency: 'USD', targetCurrency: 'PHP', sourceAmount: 200, targetAccount: 12345678 });
  assert.deepEqual(calls[4].body, { targetAccount: 12345678, quoteUuid: 'quote-uuid', customerTransactionId: 'key-1', details: { reference: 'Dulcy payroll 2026-11-30' } });
  assert.deepEqual(calls[5].body, { type: 'BALANCE' });
  await assert.rejects(w.send({ amount: 200, currency: 'USD', recipientId: '12345678', reference: 'BAD', idempotencyKey: 'key-2' }), (e: Error) => !e.message.includes('wise-secret-token') && /\[token\]/.test(e.message));
  assert.equal(wisePayer(PAYCFG({ wiseApiToken: undefined })), null);
});

// ======================= 3. talk like Alex =======================
test('voice: the profile is built from Alex\'s words; the no-fluff rule bans the filler; every agent prompt carries both', () => {
  const profile = fs.readFileSync(path.join(REPO, VOICE_FILE), 'utf8');
  for (const want of [/The answer first/, /you know what I mean/, /Short sentences/, /No big blocks|Banned/, /That's planning math, not a promise/, /I'd recommend considering/, /I don't need a button, just fix it/]) assert.match(profile, want);
  const v = alexVoice(REPO);
  assert.ok(v.startsWith(NO_FLUFF));
  assert.match(v, /# Alex's voice \(company\/alex-voice\.md\)/);
  assert.match(NO_FLUFF, /The answer first \(one line\), then the support .*then optional details/);
  for (const p of ["that's planning math, not a promise", "i'd recommend considering"]) assert.ok((BANNED_PHRASES as readonly string[]).includes(p));
  assert.deepEqual(fluffHits("That’s planning math, not a promise. I'd recommend considering a top-up."), ["that's planning math, not a promise", 'planning math', "i'd recommend considering"]);
  assert.deepEqual(fluffHits('Done: 2 tasks marked complete.'), []);
  assert.equal(alexVoice('/nonexistent'), NO_FLUFF, 'no file: the rule still applies');
  const prompts: Record<string, string> = {
    'Cole Gmail drafts': gmailDraftSystem(REPO), 'Cole Close drafts': coleDraftSystem(REPO), 'Atlas Slack replies': slackJudgeSystem(REPO), 'Atlas plan cards': plannerSystem(REPO),
    'Echo drafts': sharedKnowledge(REPO), 'Scribe writer': scribeSystem(REPO, 'writer'), 'Scribe reviewer': scribeSystem(REPO, 'reviewer'), Sienna: siennaSystem(REPO),
  };
  for (const [who, p] of Object.entries(prompts)) { assert.ok(p.includes(NO_FLUFF), `${who}: no-fluff rule`); assert.ok(p.includes("# Alex's voice (company/alex-voice.md)"), `${who}: voice profile`); }
});

test('voice: every chat agent gets the voice and the no-fluff rule in its first (cached) instruction block', { skip }, async () => {
  const seen: string[][] = [];
  const model: ChatModel = async (stable) => { seen.push(stable); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  for (const agent of ['Ada', 'Ledger', 'Cole', 'Echo', 'Scribe', 'Sienna', 'Atlas'] as const) await chatTurn({ db, cfg: cfg(), at: fakeAt({}) as any, model, user: OWNER() }, { agent, message: 'hi' });
  assert.equal(seen.length, 7);
  for (const s of seen) { assert.ok(s.length <= 3, 'at most 3 cached blocks'); assert.ok(s[0].includes(NO_FLUFF)); assert.match(s[0], /# Alex's voice \(company\/alex-voice\.md\)/); }
});

// ======================= 4. Gmail switch-over catch-up =======================
const ME = 'alex@dulcy.io';
const gm = (o: Partial<GmailMsg> & { id: string }): GmailMsg => ({
  threadId: o.id, internalMs: 0, labels: ['INBOX'], from: 'Jane Doe <jane@client.test>', fromEmail: 'jane@client.test', fromName: 'Jane Doe',
  to: ME, cc: '', subject: 'Question', date: 'Mon, 30 Nov 2026', messageId: `<${o.id}@mail.test>`, headers: {}, text: 'Hi Alex, can we add 2 more seats?', calendar: '', ...o,
});
function reader(box: GmailMsg[]): GmailReader {
  return {
    async mailbox() { return ME; },
    async list(q) { const who = /^\(from:(\S+) OR/.exec(q)?.[1]; return box.filter((m) => (who ? m.fromEmail === who : m.labels.includes('INBOX'))).reverse().map((m) => ({ id: m.id, threadId: m.threadId })); },
    async message(id) { const m = box.find((x) => x.id === id); if (!m) throw new Error('gone'); return m; },
    async thread(t) { return box.filter((x) => x.threadId === t); },
  };
}
const brain = (): GmailBrain & { classified: string[] } => {
  const classified: string[] = [];
  return {
    classified,
    async classify(x) { classified.push(x.subject); return /lunch|fyi/i.test(x.subject) ? { category: 'fyi', needsAlex: false, why: '' } : /contract/i.test(x.subject) ? { category: 'contract_reply', needsAlex: true, why: '' } : { category: 'client_request', needsAlex: true, why: '' }; },
    async draft() { return { who: '', said: ['Asks for 2 more seats'], needs: 'A yes and a price', missing: [], reply: 'Hey Jane, yes we can. I\'ll send the numbers today.\nAlex', prep: [], meetingTitle: '' }; },
  };
};
const ms = (iso: string) => Date.parse(iso);

test('Gmail switch-over: the first run after a deploy surfaces the unanswered sales emails of the last 12 hours (4:19 pm and 5:29 pm ET), once', { skip }, async () => {
  const box: GmailMsg[] = [
    gm({ id: 'e1', subject: 'Contract question', fromEmail: 'pat@bigpxl.test', from: 'Pat <pat@bigpxl.test>', fromName: 'Pat', internalMs: ms('2026-11-30T21:19:00Z') }), // 4:19 pm ET
    gm({ id: 'e2', subject: 'Can we add seats?', internalMs: ms('2026-11-30T22:29:00Z') }), // 5:29 pm ET
    gm({ id: 'e3', threadId: 't3', subject: 'Contract signed?', fromEmail: 'sam@x.test', from: 'Sam <sam@x.test>', internalMs: ms('2026-11-30T22:00:00Z') }),
    gm({ id: 'e3r', threadId: 't3', subject: 'Re: Contract signed?', fromEmail: ME, from: `Alex <${ME}>`, labels: ['SENT'], internalMs: ms('2026-11-30T22:10:00Z') }), // Alex answered e3
    gm({ id: 'e4', subject: 'Weekly digest', headers: { 'list-unsubscribe': '<x>' }, fromEmail: 'news@saas.test', from: 'SaaS <news@saas.test>', internalMs: ms('2026-11-30T21:30:00Z') }),
    gm({ id: 'e5', subject: 'Contract from this morning', fromEmail: 'old@x.test', from: 'Old <old@x.test>', internalMs: ms('2026-11-30T09:00:00Z') }), // 14+ hours before
    gm({ id: 'e6', subject: 'Lunch FYI', fromEmail: 'bob@x.test', from: 'Bob <bob@x.test>', internalMs: ms('2026-11-30T22:40:00Z') }),
  ];
  // The deploy before: its first look recorded everything (no message), as it did on 2026-11-30.
  await markSeen(db, box.map((m) => `gmailin:${m.id}`));
  await setWatchState(db, 'cole-gmail', { cursor: String(ms('2026-11-30T23:00:00Z')) });
  await setWatchState(db, CATCH_UP_STATE, { cursor: 'a'.repeat(40) });
  const b = brain();
  const deploy = cfg({ engineCommit: 'b'.repeat(40) });
  const r = await gmailWatch(db, deploy, { reader: { ...reader(box), async sendAs() { return [ME, 'alex@alias.test'] } }, brain: b, closeFacts: null }, new Date('2026-11-30T23:45:00Z'));
  assert.deepEqual([r.fresh, r.catchUpChecked, r.caughtUp], [0, 3, 2], JSON.stringify(r.reasons));
  // The card's From picker (2026-12-04): the mailbox first (the default), then the other "Send mail as" addresses.
  const card = (await db.query(`SELECT payload FROM hq_chat_sends WHERE channel='gmail' ORDER BY id LIMIT 1`)).rows[0].payload;
  assert.deepEqual([card.from, card.fromOptions], [ME, [ME, 'alex@alias.test']]);
  assert.ok(!b.classified.includes('Weekly digest') && !b.classified.includes('Contract signed?') && !b.classified.includes('Contract from this morning'), 'newsletter, answered and 12h+ old are not looked at');
  assert.ok(r.reasons.some((x) => /Lunch FYI: not important/.test(x)), 'the FYI stays quiet');
  const msgs = (await db.query(`SELECT author, text, dedupe_key FROM hq_chat_messages ORDER BY id`)).rows;
  assert.deepEqual(msgs.map((m) => [m.author, m.dedupe_key.split(':u')[0]]), [['Cole', 'gmail-in:e1'], ['Atlas', 'gmail-in:e2']]);
  assert.match(msgs[0].text, /^Catch-up: this came in at 4:19 PM ET before I was switched on, and you haven't replied yet\./);
  assert.match(msgs[1].text, /^Catch-up: this came in at 5:29 PM ET/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_sends WHERE channel='gmail' AND status='draft'`)).rows[0].n, 2, 'a draft each; nothing sent');

  // The same deploy again, and the next deploy: nothing repeats, nothing is classified again.
  const n = b.classified.length;
  assert.equal((await gmailWatch(db, deploy, { reader: reader(box), brain: b, closeFacts: null }, new Date('2026-11-30T23:47:00Z'))).caughtUp, 0);
  assert.equal((await gmailWatch(db, cfg({ engineCommit: 'c'.repeat(40) }), { reader: reader(box), brain: b, closeFacts: null }, new Date('2026-11-30T23:55:00Z'))).caughtUp, 0);
  assert.equal(b.classified.length, n);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n, 2);
});

test('Gmail switch-over: the very first look also surfaces unanswered ones (newest per thread); one the normal watch already messaged is not repeated', { skip }, async () => {
  const box: GmailMsg[] = [
    gm({ id: 'f1', threadId: 'tf', subject: 'Contract v1', internalMs: ms('2026-11-30T20:00:00Z') }),
    gm({ id: 'f2', threadId: 'tf', subject: 'Re: Contract v1', internalMs: ms('2026-11-30T21:00:00Z') }),
  ];
  const b = brain();
  const c = cfg({ engineCommit: 'd'.repeat(40) });
  const r = await gmailWatch(db, c, { reader: reader(box), brain: b, closeFacts: null }, new Date('2026-11-30T23:00:00Z'));
  assert.equal(r.first, true);
  assert.equal(r.caughtUp, 1);
  assert.deepEqual(b.classified, ['Re: Contract v1'], 'only the newest unanswered email of the thread');
  // A new email: the normal watch messages it; a later deploy's catch-up does not repeat it.
  box.push(gm({ id: 'f3', threadId: 't3', subject: 'Contract v2', internalMs: ms('2026-11-30T23:01:00Z') }));
  assert.equal((await gmailWatch(db, c, { reader: reader(box), brain: b, closeFacts: null }, new Date('2026-11-30T23:03:00Z'))).messages, 1);
  assert.equal((await gmailWatch(db, cfg({ engineCommit: 'e'.repeat(40) }), { reader: reader(box), brain: b, closeFacts: null }, new Date('2026-11-30T23:10:00Z'))).caughtUp, 0);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n, 2);
});
