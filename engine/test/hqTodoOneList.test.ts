// HQ fixes from Alex's live test, 2026-11-30: the To-do and the Airtable PM tasks are ONE list (never twice), any day
// with the ‹ › arrows, "Not mine" on agent alerts (Done in Airtable with a note), alerts on the agent's page, and the
// alert copies to close. Fake Airtable; nothing real is written.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TASKS, TF, _resetClientCache } from '../src/hq/tasks.js';
import { MF, PORTAL_USERS, PU, _resetMyTasksCache, actOnMyTask, agentAlerts, alertCleanup, nextMonday, notMineNote, toMyTask, type MyTask } from '../src/hq/myTasks.js';
import { handledItems, pmNeedItems, tomorrowItems, withoutTwice, type NeedItem, type DaySources } from '../src/hq/needs.js';

const NOW = new Date('2026-11-30T17:00:00Z'); // Monday, 12:00 New York
const task = (id: string, o: Partial<MyTask> = {}): MyTask => ({ id, name: 'A task', client: '', due: '', status: 'In Progress', stage: 'Planning', priority: '', notes: '', assignees: ['recALEX0000000001'], touched: '2026-11-20T10:00:00Z', created: '2026-11-20T10:00:00Z', agent: '', money: false, ...o });
const names = new Map<string, string>();
const mk = (id: string, name: string, due = '', extra: Record<string, unknown> = {}) => toMyTask({ id, fields: { [TF.name]: name, [TF.due]: due, [TF.status]: 'In Progress', [MF.assignee]: ['recALEX0000000001'], [MF.created]: '2026-11-20', ...extra } }, names);

beforeEach(() => { _resetMyTasksCache(); _resetClientCache(); });

test('PM tasks join the to-do: own and due only, copies as one, never an agent alert', () => {
  const tasks = [
    mk('recT01', 'Prepare slides', '2026-11-30'),
    mk('recT02', 'Submit Payroll', '2026-12-01'), mk('recT03', 'Submit Payroll', '2026-12-01'),
    mk('recT04', 'Positve Reply Rate Alert - [Snowball PM] Healthcare platforms', '2026-11-29'),
    mk('recT05', 'New Campaign - Twenty West Media (Internal)', '2026-11-28'),
    mk('recT06', 'Renew the domain list', '2026-11-26'),
    mk('recT07', 'Plan Q1', '2026-12-20'),
    mk('recT08', 'Old idea', '2026-10-01'),
  ];
  const items = pmNeedItems(tasks, '2026-11-30', NOW);
  assert.deepEqual(items.map((i) => i.title).sort(), ['Prepare slides', 'Renew the domain list', 'Submit Payroll']);
  const pay = items.find((i) => i.title === 'Submit Payroll')!;
  assert.deepEqual(pay.pm?.ids, ['recT02', 'recT03']);
  assert.equal(pay.money, true);
  assert.equal(pay.group, 'later');
  assert.equal(items.find((i) => i.title === 'Renew the domain list')!.group, 'now');
  assert.match(items.find((i) => i.title === 'Renew the domain list')!.why, /Overdue 4 d/);
  // A later day: only what is due that day.
  assert.deepEqual(pmNeedItems(tasks, '2026-12-20', NOW).map((i) => i.title), ['Plan Q1']);
  assert.equal(pmNeedItems(tasks, '2026-12-20', NOW)[0].outcome, 'Due 12/20');
});

test('one list: a PM task that says the same as an ask is not shown twice', () => {
  const ask = { key: 'ask:1', kind: 'ask', title: 'Submit payroll', pm: undefined } as unknown as NeedItem;
  const pm = pmNeedItems([mk('recT02', 'Submit Payroll', '2026-11-30'), mk('recT09', 'Prepare slides', '2026-11-30')], '2026-11-30', NOW);
  const out = withoutTwice([ask, ...pm, ...pm]);
  assert.deepEqual(out.map((i) => i.title), ['Submit payroll', 'Prepare slides']);
});

test('any day: handled on a past day, coming up on a later day (labels say the date)', () => {
  const src: DaySources = {
    owner: true, decided: [{ id: 'recD', pile: 'Replies', agent: 'Echo', title: 'Reply to Dana', status: 'Approved', decidedAt: '2026-11-28T15:00:00Z', decidedBy: 'Alex' }],
    asks: [{ id: 7, title: 'Send W-9', due: '2026-12-03', done: null, priority: 'normal', agent: 'Ledger', created: '2026-11-20T10:00:00Z' } as any],
    fixed: [], tasks: [], signupEvents: [], issues: [], quietUntil: new Map(), now: NOW.getTime(),
  };
  assert.equal(handledItems({ ...src, day: '2026-11-28' }).length, 1);
  assert.equal(handledItems(src).length, 0, 'yesterday (11/29) had nothing');
  const later = tomorrowItems({ ...src, day: '2026-12-03' });
  assert.equal(later.length, 1);
  assert.equal(later[0].outcome, 'Due 12/3');
  assert.equal(tomorrowItems(src).length, 0);
});

// ---------- Not mine, alerts per agent, cleanup ----------
function fakeAt(rows: Record<string, Record<string, unknown>>) {
  const writes: { id: string; fields: Record<string, unknown> }[] = [];
  return {
    writes,
    async list(table: string) {
      if (table === PORTAL_USERS) return [{ id: 'recALEX0000000001', fields: { [PU.name]: 'Alexander Woung', [PU.email]: 'alex@dulcy.io' } }, { id: 'recJOSH0000000001', fields: { [PU.name]: 'Joshua Soriano', [PU.email]: 'joshua@dulcy.io' } }];
      if (table === TASKS) return Object.entries(rows).map(([id, fields]) => ({ id, fields }));
      return [];
    },
    async get(table: string, id: string) { return table === TASKS && rows[id] ? { id, fields: rows[id] } : null; },
    async update(_t: string, id: string, fields: Record<string, unknown>) { writes.push({ id, fields }); Object.assign(rows[id], fields); },
    async create() { throw new Error('no creates'); },
  };
}
const ALEX = { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
const JOSH = { email: 'joshua@dulcy.io', name: 'Josh', role: 'member' as const };

test('Not mine: Done in Airtable with a note; the owner may close any agent alert, a member only their own', async () => {
  const at = fakeAt({
    recT0000000000001: { [TF.name]: 'Positve Reply Rate Alert - [Sharp Archive] Market Research', [TF.status]: 'In Progress', [TF.notes]: 'from n8n', [MF.assignee]: ['recJOSH0000000001'] },
    recT0000000000002: { [TF.name]: 'Prepare slides', [TF.status]: 'In Progress', [MF.assignee]: ['recJOSH0000000001'] },
    recT0000000000003: { [TF.name]: 'Submit Payroll', [TF.status]: 'In Progress', [MF.assignee]: ['recJOSH0000000001'] },
  });
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000001', 'notmine', NOW)).status, 200);
  const w = at.writes.at(-1)!;
  assert.equal(w.fields[TF.status], 'Done');
  assert.match(String(w.fields[TF.notes]), /^\[2026-11-30\] Closed from HQ by Alex: not a person's task \(an alert Atlas handles in HQ\)\.\n\nfrom n8n$/);
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000002', 'notmine', NOW)).status, 403, 'not an alert, not Alex\'s');
  assert.equal((await actOnMyTask(at as any, ALEX, 'recT0000000000003', 'notmine', NOW)).status, 403, 'a money task is never an alert');
  assert.equal((await actOnMyTask(at as any, JOSH, 'recT0000000000002', 'notmine', NOW)).status, 200, 'a person may close their own');
  assert.deepEqual(await actOnMyTask(at as any, JOSH, 'recT0000000000003', 'snooze', NOW, { until: 'monday' }), { status: 200, due: '2026-12-07' });
  assert.equal(nextMonday(new Date('2026-12-04T17:00:00Z')), '2026-12-07');
  assert.match(notMineNote('Josh', '', NOW), /an agent alert/);
});

test('alerts on the agent page: copies merged, newest first; cleanup closes copies and inactive clients', () => {
  const all = [
    task('recA1', { name: 'New Campaign - GLOBALMEDIAGROUP LTD', agent: 'Atlas', created: '2026-10-13', client: 'GLOBALMEDIAGROUP LTD' }),
    task('recA2', { name: 'New Campaign - GLOBALMEDIAGROUP LTD', agent: 'Atlas', created: '2026-10-15', client: 'GLOBALMEDIAGROUP LTD' }),
    task('recA3', { name: 'New Campaign -  GLOBALMEDIAGROUP LTD', agent: 'Atlas', created: '2026-11-15', client: 'GLOBALMEDIAGROUP LTD' }),
    task('recA4', { name: 'New Campaign - Lead Flo Marketing', agent: 'Atlas', created: '2026-09-24', client: 'Lead Flo Marketing' }),
    task('recA5', { name: 'Increasing Bounce Rate - [TwoTreesPPC] Fitness (Outdoors)', agent: 'Atlas', created: '2026-11-24', client: 'TwoTreesPPC' }),
    task('recE1', { name: 'Review OOO follow-ups', agent: 'Echo', created: '2026-11-20' }),
    task('recL1', { name: 'Submit Payroll', agent: 'Ledger', money: true }),
    task('recP1', { name: 'Prepare slides' }),
  ];
  const atlas = agentAlerts(all, 'Atlas');
  assert.deepEqual(atlas.map((a) => [a.id, a.copies]), [['recA5', 1], ['recA3', 3], ['recA4', 1]]);
  assert.deepEqual(atlas[1].ids.sort(), ['recA1', 'recA2', 'recA3']);
  assert.equal(agentAlerts(all, 'Ledger').length, 0, 'money tasks stay the person\'s');
  const plan = alertCleanup(all, new Set(['GLOBALMEDIAGROUP LTD', 'TwoTreesPPC']));
  assert.deepEqual(plan.map((p) => `${p.id}:${p.why.split(' ')[0]}`).sort(), ['recA1:duplicate', 'recA2:duplicate', 'recA4:client']);
});

test('agent tasks cleanup: plan-next for ended campaigns and duplicates close; plans and waiting-on-you stay', async () => {
  const { cleanupPlan, cleanupReport } = await import('../src/hq/taskCleanup.js');
  const t = (id: number, agent: string, key: string, title: string, o: Partial<{ client: string; status: string; updated: string }> = {}) => ({ id, agent, key, title, client: o.client ?? '', status: o.status ?? 'open', updated: o.updated ?? `2026-11-${String(10 + id).padStart(2, '0')}T10:00:00Z` });
  const open = [
    t(1, 'Atlas', 'plan-next:recLIVE', 'Plan next campaign for GMG', { client: 'GMG' }),
    t(2, 'Atlas', 'plan-next:recENDED', 'Plan next campaign for Lead Flo', { client: 'Lead Flo' }),
    t(3, 'Atlas', 'plan:7', 'New campaign for Twenty West', { client: 'Twenty West', status: 'in_progress' }),
    t(4, 'Atlas', 'plan:8', 'New campaign for Twenty West', { client: 'Twenty West', status: 'in_progress' }),
    t(5, 'Atlas', 'bounce:66:1', 'Bounce 4.2% on [GMG] Beauty', { client: 'GMG' }),
    t(6, 'Atlas', 'fixit:Atlas:a', 'Bounce 4.2% on [GMG] Beauty', { client: 'GMG' }),
    t(7, 'Atlas', 'fixit:Atlas:b', 'Check copy', { status: 'waiting_alex' }),
    t(8, 'Atlas', 'fixit:Atlas:c', 'Check copy', { status: 'waiting_alex' }),
  ];
  const lines = cleanupPlan(open, new Set(['recLIVE']));
  assert.deepEqual(lines.map((l) => l.id).sort(), [2, 5]);
  assert.match(lines.find((l) => l.id === 5)!.why, /duplicate of #6/);
  assert.equal(cleanupPlan(open, null).length, 1, 'campaigns not read: duplicates only');
  assert.match(cleanupReport(open, lines, false), /Atlas: 8 open/);
});

test('agent tasks cleanup, one-time steps (Alex 2026-11-30): Atlas sales tasks → Cole; per-inbox rest tasks close into one', { skip: !process.env.TEST_DATABASE_URL ? 'TEST_DATABASE_URL not set' : false }, async () => {
  const { reassignPlan, restRollupPlan, applyReassign, cleanupReport, openTasks } = await import('../src/hq/taskCleanup.js');
  const { createPool, migrate } = await import('../src/db/pool.js');
  const { upsertAgentTask } = await import('../src/hq/agentTasks.js');
  const t = (id: number, agent: string, key: string, title: string, status = 'open') => ({ id, agent, key, title, client: '', status, updated: '2026-11-30T10:00:00Z' });
  const open = [
    t(1, 'Atlas', 'fixit:Atlas:a', 'Sales data: Signed agreements not linked to their client'),
    t(2, 'Atlas', 'fixit:Atlas:b', 'Sales data: One deal, several agreement records'),
    t(3, 'Atlas', 'onboard:recW', 'Onboard Brilliant'),
    t(4, 'Atlas', 'plan:9', 'New campaign for Twenty West'),
    t(5, 'Atlas', 'rest:recAcc1', 'Rest a@x.io until its retest', 'in_progress'),
    t(6, 'Atlas', 'rest:recAcc2', 'Replace x.io? (b@x.io failed its retest)', 'waiting_alex'),
    t(7, 'Atlas', 'rest:all', '2 inboxes resting · next test Fri', 'in_progress'),
    t(8, 'Cole', 'fixit:Cole:c', 'Sales data: Contracts sent 90+ days ago, still open'),
  ];
  assert.deepEqual(reassignPlan(open).map((l) => [l.id, l.to]), [[1, 'Cole'], [2, 'Cole']]);
  assert.deepEqual(restRollupPlan(open).map((l) => l.id), [5], 'a replacement waiting for Alex and the one summary task stay');
  assert.match(cleanupReport(open, restRollupPlan(open), false, reassignPlan(open)), /Would move 2 to Cole \(sales work\)/);
  // Applied on the real table: the task changes agent, keeps its title.
  const db = createPool(process.env.TEST_DATABASE_URL!); await migrate(db);
  try {
    await db.query(`DELETE FROM hq_agent_tasks WHERE source_key LIKE 'test-reassign:%'`);
    await upsertAgentTask(db, { agent: 'Atlas', key: 'test-reassign:1', title: 'Sales data: Signed deal with no client record', status: 'open' });
    const rows = (await openTasks(db)).filter((x) => x.key.startsWith('test-reassign:'));
    assert.equal(await applyReassign(db, reassignPlan(rows)), 1);
    const after = (await db.query(`SELECT agent, title FROM hq_agent_tasks WHERE source_key='test-reassign:1'`)).rows[0];
    assert.deepEqual([after.agent, after.title], ['Cole', 'Sales data: Signed deal with no client record']);
    await db.query(`DELETE FROM hq_agent_tasks WHERE source_key LIKE 'test-reassign:%'`);
  } finally { await db.end(); }
});
