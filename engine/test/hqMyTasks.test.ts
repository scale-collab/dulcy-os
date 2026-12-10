// Tasks due (Alex 2026-11-30): the viewer's own Airtable PM tasks grouped Overdue / Today / This week / Later with
// old ones set aside, what an agent watches, done / snooze written back to Airtable, and Ledger's heads-up for money
// tasks (2 days before and on the day, once, copies merged). Fake Airtable; the chat part uses the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { upsertUser } from '../src/hq/auth.js';
import { TASKS, TF } from '../src/hq/tasks.js';
import { _resetClientCache } from '../src/hq/tasks.js';
import {
  MF, PORTAL_USERS, PU, _resetMyTasksCache, actOnMyTask, agentFor, groupMyTasks, groupTask, headsUpStep, headsUpText, isMoneyTask, isOwnTask,
  ledgerTaskWatch, myTasks, tableCounts, viewerIds, type MyTask,
} from '../src/hq/myTasks.js';

// Monday 2026-11-30, 12:00 New York.
const NOW = new Date('2026-11-30T17:00:00Z');
const task = (id: string, o: Partial<MyTask> = {}): MyTask => ({ id, name: 'A task', client: '', due: '', status: 'In Progress', stage: 'Planning', priority: '', notes: '', assignees: ['recALEX0000000001'], touched: '2026-11-20T10:00:00Z', agent: '', money: false, ...o });

test('groups: overdue, today, this week (next 7 days), later; old set aside', () => {
  const v = groupMyTasks([
    task('t1', { due: '2026-11-29' }), task('t2', { due: '2026-11-30' }), task('t3', { due: '2026-12-07' }), task('t4', { due: '2026-12-08' }),
    task('t5', { due: '' }), // no due date, touched 10 days ago: Later
    task('t6', { due: '', touched: '2026-09-01T00:00:00Z' }), // no due date, untouched 90 days: old
    task('t7', { due: '2026-10-30' }), // 31 days overdue: old
    task('t8', { due: '2026-11-01' }), // 29 days overdue: still overdue
  ], NOW);
  assert.deepEqual(v.groups.overdue.map((t) => t.id), ['t1', 't8'], 'most recent first');
  assert.deepEqual(v.groups.today.map((t) => t.id), ['t2']);
  assert.deepEqual(v.groups.week.map((t) => t.id), ['t3']);
  assert.deepEqual(v.groups.later.map((t) => t.id).sort(), ['t4', 't5']);
  assert.deepEqual(v.old.map((t) => t.id).sort(), ['t6', 't7']);
  assert.equal(v.counts.old, 2);
  assert.equal(v.counts.dueNow, 3, 'overdue + today, not old');
  assert.equal(groupTask(task('x', { due: '2026-11-28' }), NOW).daysLate, 2);
});

test('what kind of task: money (Ledger) and the agent that obviously owns it', () => {
  for (const n of ['Submit Payroll', 'Review and submit Human Ramp invoice', 'Balance Accounts in Xero', 'Pay quarterly taxes', 'Pay the AWS bill']) assert.equal(isMoneyTask(n), true, n);
  for (const n of ['Finish PPC invoice automation', 'Plan interactive project management with email, billing, and cancellation flow',
    'Increasing Bounce Rate - [Twenty West] Accounting & Bookkeeping Firms, 10-50 Emply', 'ChopShop / Billy Allen — deliver list']) assert.equal(isMoneyTask(n), false, n);
  assert.equal(agentFor('Submit Payroll'), 'Ledger');
  assert.equal(agentFor('URGENT: Paused Campaign High Bounce  - [KNR Paris] SkinCare'), 'Atlas');
  assert.equal(agentFor('Positve Reply Rate Alert - [Dulcy] Influencer Marketing Agencies'), 'Atlas');
  assert.equal(agentFor('New Campaign - TwoTreesPPC'), 'Atlas');
  assert.equal(agentFor('[Inlight Insight] Panel Companies Analytical - 60% review'), 'Atlas');
  assert.equal(agentFor('Review custom reply spacing'), 'Echo');
  assert.equal(agentFor('Repair mailbox sync/counts'), 'Riley');
  assert.equal(agentFor("Prepare Youssef's slide presentation"), '');
  // Sales items are Cole's (Alex 2026-11-30): agreements, contracts, deals; a campaign alert stays Atlas's.
  assert.equal(agentFor('Link signed agreement to client - Brilliant'), 'Cole');
  assert.equal(agentFor('Contract follow-up: MJJ'), 'Cole');
  assert.equal(agentFor("Won't launch: campaign failed - [Acme] Roofers"), 'Atlas');
  // A money task stays the person's own (Ledger only reminds); an alert is the agent's.
  assert.equal(isOwnTask({ agent: 'Ledger', money: true }), true);
  assert.equal(isOwnTask({ agent: 'Atlas', money: false }), false);
  assert.equal(isOwnTask({ agent: '', money: false }), true);
});

test('who is the viewer in Airtable: email, then name, then first name', () => {
  const people = [{ id: 'recA', name: 'Alexander Woung', email: 'alex@dulcy.io' }, { id: 'recJ', name: 'Joshua Soriano', email: 'joshua@dulcy.io' }, { id: 'recD', name: 'Dylan Covello', email: 'dylan@dulcy.io' }];
  assert.deepEqual(viewerIds({ email: 'ALEX@dulcy.io', name: 'Alex' }, people), ['recA']);
  assert.deepEqual(viewerIds({ email: 'josh@dulcy.io', name: 'Josh' }, people), ['recJ']);
  assert.deepEqual(viewerIds({ email: 'someone@x.com', name: 'Dylan Covello' }, people), ['recD']);
  assert.deepEqual(viewerIds({ email: 'al@x.com', name: 'Al' }, people), [], 'two letters: no loose match');
  assert.deepEqual(viewerIds({ email: 'pat@x.com', name: 'Pat' }, people), []);
});

// ---------- a fake Airtable with the Tasks, Portal Users and Workspaces tables ----------
function fakeAt(rows: Record<string, Record<string, unknown>>) {
  const writes: { table: string; id: string; fields: Record<string, unknown> }[] = [];
  const lists: string[] = [];
  const at = {
    writes, lists,
    async list(table: string) {
      lists.push(table);
      if (table === PORTAL_USERS) return [{ id: 'recALEX0000000001', fields: { [PU.name]: 'Alexander Woung', [PU.email]: 'alex@dulcy.io' } }, { id: 'recJOSH0000000001', fields: { [PU.name]: 'Joshua Soriano', [PU.email]: 'joshua@dulcy.io' } }];
      if (table === TASKS) return Object.entries(rows).filter(([, f]) => f[TF.status] !== 'Done').map(([id, fields]) => ({ id, fields }));
      return [];
    },
    async get(table: string, id: string) { return table === TASKS && rows[id] ? { id, fields: rows[id] } : null; },
    async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ table, id, fields }); Object.assign(rows[id], fields); },
    async create() { throw new Error('no creates'); },
  };
  return at;
}
const row = (name: string, due: string, who: string[], extra: Record<string, unknown> = {}) => ({ [TF.name]: name, [TF.due]: due, [TF.status]: 'In Progress', [TF.stage]: 'Planning', [MF.assignee]: who, [MF.created]: '2026-11-20', ...extra });
const ALEX = { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
const JOSH = { email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };

beforeEach(() => { _resetMyTasksCache(); _resetClientCache(); });

test('my tasks: only the viewer\'s open tasks; members never see Ledger', async () => {
  const at = fakeAt({
    recT0000000000001: row('Submit Payroll', '2026-12-01', ['recALEX0000000001']),
    recT0000000000002: row('Submit Payroll', '2026-12-01', ['recALEX0000000001']),
    recT0000000000003: row('URGENT: Paused Campaign High Bounce - [Acme] X', '2026-11-29', ['recALEX0000000001']),
    recT0000000000004: row('Prepare slides', '2026-11-30', ['recALEX0000000001']),
    recT0000000000005: row('Set Up Inbox Manager', '2026-11-30', ['recJOSH0000000001']),
    recT0000000000006: row('Pay quarterly taxes', '2026-12-03', ['recJOSH0000000001']),
    recT0000000000007: row('Unassigned thing', '2026-11-30', []),
    recT0000000000008: row('Done thing', '2026-11-30', ['recALEX0000000001'], { [TF.status]: 'Done' }),
  });
  const a = await myTasks(at as any, ALEX, {}, NOW);
  assert.equal(a.matched, true);
  assert.equal(a.counts.open, 4);
  assert.deepEqual(a.groups.today.map((t) => t.name), ['Prepare slides']);
  assert.deepEqual(a.groups.week.map((t) => t.agent), ['Ledger', 'Ledger']);
  assert.equal(a.groups.overdue[0].agent, 'Atlas');
  assert.equal(a.counts.money, 2);
  assert.deepEqual(a.table, { open: 7, old: 0, money: 3, agents: 2, unassigned: 1 });
  const j = await myTasks(at as any, JOSH, {}, NOW);
  assert.equal(j.counts.open, 2);
  assert.equal(j.table, undefined, 'members do not get the whole table');
  assert.ok(j.groups.week.every((t) => t.agent !== 'Ledger'), 'no Ledger tag for a member');
  assert.ok(j.groups.week.every((t) => t.money), 'still a money task (their own)');
  assert.ok(at.lists.filter((t) => t === TASKS).length === 1, 'one shared Tasks read (cached)');
});

test('write-back: done = Status Done, snooze = Due Date tomorrow; only your own open tasks', async () => {
  const at = fakeAt({
    recT0000000000001: row('Prepare slides', '2026-11-30', ['recALEX0000000001']),
    recT0000000000002: row('Josh only', '2026-11-30', ['recJOSH0000000001']),
    recT0000000000003: row('Already done', '2026-11-30', ['recALEX0000000001'], { [TF.status]: 'Done' }),
  });
  assert.deepEqual(await actOnMyTask(at as any, ALEX, 'recT0000000000001', 'snooze', NOW), { status: 200, due: '2026-12-01' });
  assert.deepEqual(at.writes.at(-1), { table: TASKS, id: 'recT0000000000001', fields: { [TF.due]: '2026-12-01' } });
  assert.deepEqual(await actOnMyTask(at as any, ALEX, 'recT0000000000001', 'done', NOW), { status: 200 });
  assert.deepEqual(at.writes.at(-1), { table: TASKS, id: 'recT0000000000001', fields: { [TF.status]: 'Done', [TF.stage]: 'Completed' } });
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000002', 'done', NOW)).status, 403);
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000003', 'done', NOW)).status, 409);
  assert.equal((await actOnMyTask(at as any, ALEX, 'nope', 'done', NOW)).status, 400);
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000001', 'delete', NOW)).status, 400);
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000009', 'done', NOW)).status, 404);
  assert.equal(at.writes.length, 2, 'nothing else written');
});

test('Ledger heads-up: 2 days before (or the day before) and on the day', () => {
  assert.equal(headsUpStep('2026-12-02', NOW), 'soon');
  assert.equal(headsUpStep('2026-12-01', NOW), 'soon');
  assert.equal(headsUpStep('2026-11-30', NOW), 'due');
  assert.equal(headsUpStep('2026-12-03', NOW), null);
  assert.equal(headsUpStep('2026-11-29', NOW), null, 'overdue: not repeated');
  assert.equal(headsUpStep('', NOW), null);
  assert.match(headsUpText('Submit Payroll', '2026-12-01', 'soon', 2, '2026-11-30'), /"Submit Payroll" is due tomorrow \(Tue, Dec 1\)\. It is in the PM tasks 2 times/);
  assert.match(headsUpText('Pay taxes', '2026-11-30', 'due', 1, '2026-11-30'), /is due today/);
  assert.equal(tableCounts([task('a', { money: true }), task('b', { agent: 'Atlas' })], NOW).agents, 1);
});

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });

test('Ledger watch: one message per task + date + step, copies merged, from 7 AM New York, money only', { skip }, async () => {
  await db.query(`DELETE FROM hq_chat_messages WHERE dedupe_key LIKE 'ledger-task:%'`);
  await upsertUser(db, 'ledger-owner@example.com', 'owner', 'correct horse battery staple', 'Owner');
  const at = fakeAt({
    recT0000000000001: row('Submit Payroll', '2026-12-01', ['recALEX0000000001']),
    recT0000000000002: row('Submit Payroll', '2026-12-01', ['recALEX0000000001']),
    recT0000000000003: row('Pay quarterly taxes', '2026-11-30', []),
    recT0000000000004: row('Prepare slides', '2026-11-30', ['recALEX0000000001']),
    recT0000000000005: row('Increasing Bounce Rate - [X] Accounting & Bookkeeping Firms', '2026-11-30', ['recALEX0000000001']),
    recT0000000000006: row('Balance Accounts in Xero', '2026-12-05', ['recALEX0000000001']),
  });
  const owners = Number((await db.query(`SELECT count(*)::int AS n FROM hq_users WHERE role='owner' AND NOT disabled AND NOT pending`)).rows[0].n);
  assert.equal(await ledgerTaskWatch(db, at as any, new Date('2026-11-30T11:00:00Z')), 0, '6 AM New York: not yet');
  const first = await ledgerTaskWatch(db, at as any, NOW);
  assert.equal(first, 2 * owners, 'payroll (2 copies → 1) + taxes, to each owner');
  const msgs = (await db.query(`SELECT author, text, kind, link FROM hq_chat_messages WHERE dedupe_key LIKE 'ledger-task:%' ORDER BY id`)).rows;
  assert.ok(msgs.every((m: any) => m.author === 'Ledger' && m.link === 'needs'));
  assert.ok(msgs.some((m: any) => /Submit Payroll" is due tomorrow.*2 times/s.test(m.text) && m.kind === 'update'));
  assert.ok(msgs.some((m: any) => /Pay quarterly taxes" is due today/.test(m.text) && m.kind === 'needs_you'));
  _resetMyTasksCache();
  assert.equal(await ledgerTaskWatch(db, at as any, new Date('2026-11-30T20:00:00Z')), 0, 'the same day again: nothing new');
  // Snoozed to a new date: told again for that date.
  at.writes.length = 0;
  (await at.get(TASKS, 'recT0000000000003'))!.fields[TF.due] = '2026-12-01';
  _resetMyTasksCache();
  assert.equal(await ledgerTaskWatch(db, at as any, new Date('2026-11-30T21:00:00Z')), owners);
  // On the payroll day: the "due" heads-up, once.
  _resetMyTasksCache();
  const due = await ledgerTaskWatch(db, at as any, new Date('2026-12-01T13:00:00Z'));
  assert.equal(due, 2 * owners, 'payroll due + taxes due');
  _resetMyTasksCache();
  assert.equal(await ledgerTaskWatch(db, at as any, new Date('2026-12-01T15:00:00Z')), 0);
});
