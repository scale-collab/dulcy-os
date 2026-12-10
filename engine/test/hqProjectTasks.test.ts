// "Project tasks" (Alex 2026-11-30: "Where did the project management tasks go?"): the viewer's Airtable PM tasks are a
// section under the to-do again, for the selected day (overdue / due that day / this week), copies as one, never twice
// with an ask, alerts folded. Real-shaped Airtable rows (field ids, Assignee links as the REST API returns them, the
// real Portal Users rows for Alex and Josh, a client contact named Alex); fake Airtable, nothing real is read or written.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TASKS, TF, _resetClientCache } from '../src/hq/tasks.js';
import { MF, PORTAL_USERS, PU, _resetMyTasksCache } from '../src/hq/myTasks.js';
import { projectTaskSections, projectTasks } from '../src/hq/projectTasks.js';
import { toMyTask } from '../src/hq/myTasks.js';

const NOW = new Date('2026-12-01T17:00:00Z'); // Tuesday, 12:00 New York
const ALEX_REC = 'rec0uiatKT3onVuwk', JOSH_REC = 'recMSulKeJUQ7phxW';
const PEOPLE = [
  { id: ALEX_REC, fields: { [PU.name]: 'Alexander Woung', [PU.email]: 'alex@dulcy.io' } },
  { id: 'rec8Jt755TkWeIrQH', fields: { [PU.name]: 'Dylan Covello', [PU.email]: 'dylan@dulcy.io' } },
  { id: JOSH_REC, fields: { [PU.name]: 'Joshua Soriano', [PU.email]: 'joshua@dulcy.io' } },
  { id: 'recCLIENTalex0001', fields: { [PU.name]: 'Alexis Client', [PU.email]: 'alexis@clientco.com' } },
];
let n = 0;
/** One Tasks row as the Airtable REST API returns it (single selects as names, links as record ids). */
const row = (name: string, due: string, who: string[], o: Record<string, unknown> = {}) => ({
  id: `recTASK${String(++n).padStart(10, '0')}`, createdTime: '2026-11-24T21:02:21.000Z',
  fields: { [TF.name]: name, [TF.due]: due, [TF.status]: 'In Progress', [TF.stage]: 'Planning', [TF.priority]: 'Medium', [MF.assignee]: who, [MF.created]: '2026-11-24', [MF.stageChanged]: '2026-11-24T21:02:21.000Z', ...o },
});
function rows() {
  n = 0;
  return [
    row('Prepare Youssef\'s slide presentation', '2026-11-18', [ALEX_REC]),
    row('Submit Payroll', '2026-12-01', [ALEX_REC]), row('Submit Payroll', '2026-12-01', [ALEX_REC]),
    row('Send W-9 to the bank', '2026-12-03', [ALEX_REC]),
    row('Record the onboarding video', '2026-12-05', [ALEX_REC, JOSH_REC]),
    row('Plan Q1 offsite', '2026-12-20', [ALEX_REC]),
    row('Fix old intake form', '2026-10-01', [ALEX_REC]),
    row('Idea with no date', '', [ALEX_REC]),
    row('Increasing Bounce Rate - [GLOBALMEDIAGROUP LTD] Beauty & Personal Care - $10M+, US/UK - Direct Emails', '2026-11-26', [ALEX_REC]),
    row('Positve Reply Rate Alert - [Twenty West Media] Landscaping, 1-200 Emply - USA', '2026-11-24', [ALEX_REC]),
    row('Follow up with Pete about the proposal deck', '2026-12-01', [ALEX_REC]),
    row('Update OOO tracker', '2026-11-30', [JOSH_REC]),
    row('Clean the inbox labels', '2026-12-02', [JOSH_REC]),
    row('Already done', '2026-12-01', [ALEX_REC], { [TF.status]: 'Done' }),
  ];
}
function fakeAt(list = rows()) {
  return {
    async list(table: string, formula?: string) {
      if (table === PORTAL_USERS) return PEOPLE.map((r) => ({ ...r }));
      if (table === TASKS) return list.filter((r) => !/Status/.test(formula ?? '') || r.fields[TF.status] !== 'Done');
      return [];
    },
  };
}
const fakeDb = (titles: string[]) => ({ query: async () => ({ rows: titles.map((t, i) => ({ id: i + 1, agent: 'Ada', title: t, why: '', steps: '', action_label: '', action_url: '', priority: 'normal', audience: 'owner', dedupe_key: '', created_at: NOW, done_at: null, done_by: null, snoozed_until: null })), rowCount: titles.length }) });
const ALEX = { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
const JOSH = { email: 'joshua@dulcy.io', name: 'Josh', role: 'member' as const };

beforeEach(() => { _resetMyTasksCache(); _resetClientCache(); });

test('real-shaped: Alex sees his own PM tasks for today: overdue, due today, this week; copies as one; alerts folded', async () => {
  const v = await projectTasks(fakeAt() as any, null, ALEX, undefined, NOW);
  assert.equal(v.matched, true);
  assert.equal(v.who, 'Alexander Woung');
  assert.equal(v.date, '2026-12-01');
  assert.deepEqual(v.overdue.map((r) => r.name), ['Prepare Youssef\'s slide presentation']);
  assert.equal(v.overdue[0].when, 'Overdue 13 d (due 11/18)');
  assert.deepEqual(v.due.map((r) => r.name), ['Follow up with Pete about the proposal deck', 'Submit Payroll']);
  const pay = v.due.find((r) => r.name === 'Submit Payroll')!;
  assert.equal(pay.copies, 2); assert.equal(pay.ids.length, 2); assert.equal(pay.money, true); assert.equal(pay.agent, 'Ledger'); assert.equal(pay.when, 'Due today');
  assert.deepEqual(v.week.map((r) => [r.name, r.when]), [['Send W-9 to the bank', 'Due 12/3'], ['Record the onboarding video', 'Due 12/5']]);
  assert.deepEqual(v.alerts.map((r) => r.agent), ['Atlas', 'Atlas'], 'bounce / reply-rate alerts are folded, not his work');
  assert.equal(v.hidden, 1, 'only a later task (12/20) waits for its week');
  assert.equal(v.older.length, 2, 'too old (10/01) and undated are listed, folded (Alex 2026-12-10: no "N not shown" line)');
  assert.ok(v.older.some((r) => r.when === 'No due date'));
  assert.ok(![...v.overdue, ...v.due, ...v.week].some((r) => r.name === 'Already done'));
});

test('real-shaped: Josh (HQ login "Josh") matches Joshua Soriano; a client contact named Alexis never matches Alex', async () => {
  const v = await projectTasks(fakeAt() as any, null, JOSH, undefined, NOW);
  assert.equal(v.who, 'Joshua Soriano');
  assert.deepEqual(v.overdue.map((r) => r.name), ['Update OOO tracker']);
  assert.deepEqual(v.week.map((r) => r.name), ['Clean the inbox labels', 'Record the onboarding video']);
  // By name only (a different login email): still Alexander Woung, not the client.
  const byName = await projectTasks(fakeAt() as any, null, { email: 'alexander@other.io', name: 'Alex', role: 'owner' }, undefined, NOW);
  assert.equal(byName.who, 'Alexander Woung');
  // Nobody in Portal Users: nothing shown, matched false (the page says so).
  const nobody = await projectTasks(fakeAt() as any, null, { email: 'zed@dulcy.io', name: 'Zed', role: 'member' }, undefined, NOW);
  assert.equal(nobody.matched, false);
  assert.equal(nobody.due.length + nobody.overdue.length + nobody.week.length, 0);
});

test('the selected day: sections are relative to that day (a later day and a past day)', async () => {
  const later = await projectTasks(fakeAt() as any, null, ALEX, '2026-12-03', NOW);
  assert.deepEqual(later.due.map((r) => r.name), ['Send W-9 to the bank']);
  assert.equal(later.due[0].when, 'Due 12/3');
  assert.deepEqual(later.week.map((r) => r.name), ['Record the onboarding video']);
  assert.ok(later.overdue.some((r) => r.name === 'Submit Payroll' && r.when === 'Overdue 2 d (due 12/1)'), 'still open on 12/3 = overdue then');
  const past = await projectTasks(fakeAt() as any, null, ALEX, '2026-11-25', NOW);
  assert.deepEqual(past.overdue.map((r) => r.name), ['Prepare Youssef\'s slide presentation']);
  assert.equal(past.overdue[0].when, 'Overdue 7 d (due 11/18)');
  assert.deepEqual(past.week.map((r) => r.name), ['Follow up with Pete about the proposal deck', 'Submit Payroll'], 'due 12/1 is within the week after 11/25 (copies as one)');
});

test('never twice: a task that says the same as an open ask (or a to-do item the page shows) is left out', async () => {
  const v = await projectTasks(fakeAt() as any, fakeDb(['Submit payroll']) as any, ALEX, undefined, NOW);
  assert.ok(!v.due.some((r) => r.name === 'Submit Payroll'));
  assert.ok(v.due.some((r) => r.name === 'Follow up with Pete about the proposal deck'));
  const pure = projectTaskSections(rows().filter((r) => r.fields[TF.status] !== 'Done').map((r) => toMyTask(r as any, new Map())), '2026-12-01', { skip: ['Follow up with Pete about the proposal deck!'], owner: true });
  assert.deepEqual(pure.due.map((r) => r.name), ['Submit Payroll']);
});

test('a member never sees the Ledger tag on a money task', async () => {
  const v = await projectTasks(fakeAt([row('Submit Payroll', '2026-12-01', [JOSH_REC])]) as any, null, JOSH, undefined, NOW);
  assert.equal(v.due[0].agent, '');
});
