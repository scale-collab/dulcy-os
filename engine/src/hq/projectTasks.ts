// "Project tasks" on the To-do and Today pages (Alex 2026-11-30: "Where did the tasks go underneath here? Never said to
// remove that. Where did the project management tasks go?"). The 2026-11-30 build merged the Airtable PM tasks into the
// to-do list and dropped the block; on Today they then showed nowhere at all (Today's to-do is read once per role, with
// no viewer to match the Assignee to). This brings back one clearly visible section BELOW the to-do items, per viewer,
// for the selected day:
//   Overdue (due before that day, less than 30 days late) · Due that day · This week (the 7 days after it).
// Only the viewer's own open tasks (Assignee = their Portal Users row, myTasks.ts viewerIds). Copies (same name and due
// date) are one row; a task that says the same as one of the viewer's open asks is not shown twice (the page also hides
// one that says the same as a to-do item it shows). Alerts the automations make (bounce, reply rate, new campaign…) are
// on one folded line, not listed as the person's work. Done / Not now / Not mine stay (/my-tasks/<id>/...).
import type { Db } from '../db/pool.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { addDays, nyDate } from './tasks.js';
import { isMoneyTask, MY_TASKS_LIMITS, openTaskRows, portalUsers, TASKS_URL, viewerIds, type MyTask } from './myTasks.js';
import { listAsks } from './asks.js';

export interface ProjectTaskRow {
  /** Its copies' record ids (Done / Not now / Not mine act on every copy). */
  ids: string[]; name: string; due: string; client: string; copies: number; money: boolean;
  /** The agent that watches it ('' = none; Ledger for money tasks, owner only). */
  agent: string; priority: string; notes: string; daysLate: number;
  /** "Overdue 4 d (due 11/26)", "Due today", "Due 12/3". */
  when: string;
}
export interface ProjectTaskSections {
  overdue: ProjectTaskRow[]; due: ProjectTaskRow[]; week: ProjectTaskRow[]; alerts: ProjectTaskRow[];
  /** Undated or 30+ days late (Alex 2026-12-10: no "N not shown" line; show them, folded, so they can be closed). */
  older: ProjectTaskRow[];
  /** Due after the week shown: they appear when their week comes (no longer printed). */
  hidden: number;
}
export interface ProjectTasksView extends ProjectTaskSections {
  date: string; today: string; matched: boolean; who: string; airtableUrl: string; readAt: string;
}

/** The same title as another item (case, spaces and punctuation ignored). Pure. */
export const titleKey = (t: string) => String(t ?? '').toLowerCase().replace(/[\s ]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();
const slashDay = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
/**
 * An alert an n8n / Airtable automation made (RULES 2026-11-30: 60% review, bounce, reply rate, new campaign,
 * replenishment, warm-up; "URGENT: Campaign Failed"). Only these fold into the alerts line. A task that only mentions
 * an agent's area ("Follow up with Pete about the proposal", "Update OOO tracker") is the person's own project task:
 * the broader agent match (myTasks.agentFor) hid those from Alex. Pure.
 */
export const isAutoAlert = (name: string): boolean => !isMoneyTask(name) && /\b(bounce|paused campaign|campaign failed|reply rate|new campaign|60% review|replenish\w*|warm ?up)\b/i.test(name);
const PRIO: Record<string, number> = { Urgent: 0, High: 1, Medium: 2, Low: 3 };

/**
 * Sort the viewer's open tasks into the sections for one day (YYYY-MM-DD, New York). `skip` = titles already shown
 * elsewhere on the page (asks, to-do items): those tasks are left out so nothing shows twice. Pure.
 */
export function projectTaskSections(tasks: MyTask[], date: string, opts: { skip?: string[]; today?: string; owner?: boolean } = {}): ProjectTaskSections {
  const skip = new Set((opts.skip ?? []).map(titleKey).filter(Boolean));
  const today = opts.today ?? date;
  const weekEnd = addDays(date, MY_TASKS_LIMITS.weekDays);
  const groups = new Map<string, { t: MyTask; ids: string[] }>();
  let hidden = 0;
  const sections: ProjectTaskSections = { overdue: [], due: [], week: [], alerts: [], older: [], hidden: 0 };
  for (const t of tasks) {
    const due = (t.due || '').slice(0, 10);
    const late = due && due < date ? daysFrom(due, date) : 0;
    const inWindow = !!due && (due === date || (due > date && due <= weekEnd) || (due < date && late < MY_TASKS_LIMITS.staleOverdueDays));
    const old = !due || (due < date && late >= MY_TASKS_LIMITS.staleOverdueDays);
    if (!inWindow && (isAutoAlert(t.name) || !old)) { if (!isAutoAlert(t.name)) hidden++; continue; }
    if (!isAutoAlert(t.name) && skip.has(titleKey(t.name))) continue;
    const k = `${isAutoAlert(t.name) ? 'a' : old ? 'z' : 'o'}|${titleKey(t.name)}|${due}`;
    const g = groups.get(k);
    if (g) g.ids.push(t.id); else groups.set(k, { t, ids: [t.id] });
  }
  for (const [k, { t, ids }] of groups.entries()) {
    const due = (t.due || '').slice(0, 10);
    const late = due && due < date ? daysFrom(due, date) : 0;
    const when = !due ? 'No due date' : late ? `Overdue ${late} d (due ${slashDay(due)})` : due === today ? 'Due today' : `Due ${slashDay(due)}`;
    const row: ProjectTaskRow = {
      ids, name: t.name, due, client: t.client, copies: ids.length, money: t.money,
      agent: t.agent === 'Ledger' && opts.owner === false ? '' : t.agent, priority: t.priority, notes: t.notes.slice(0, 600), daysLate: late, when,
    };
    if (isAutoAlert(t.name)) sections.alerts.push(row);
    else if (k.startsWith('z|')) sections.older.push(row);
    else (due < date ? sections.overdue : due === date ? sections.due : sections.week).push(row);
  }
  const byDue = (a: ProjectTaskRow, b: ProjectTaskRow) => a.due.localeCompare(b.due) || (PRIO[a.priority] ?? 4) - (PRIO[b.priority] ?? 4) || a.name.localeCompare(b.name);
  sections.overdue.sort((a, b) => a.daysLate - b.daysLate || byDue(a, b)); // what slipped yesterday first
  sections.due.sort(byDue); sections.week.sort(byDue);
  sections.alerts.sort((a, b) => a.daysLate - b.daysLate || byDue(a, b));
  sections.older.sort((a, b) => (a.due ? 0 : 1) - (b.due ? 0 : 1) || a.daysLate - b.daysLate || byDue(a, b));
  sections.hidden = hidden;
  return sections;
}

/** GET /project-tasks?date=: the viewer's project tasks for one day (reads cached 60 s; never writes). */
export async function projectTasks(at: Pick<HqAirtable, 'list'>, db: Db | null, user: Pick<HqUser, 'email' | 'name' | 'role'>, date?: string, now = new Date()): Promise<ProjectTasksView> {
  const today = nyDate(now);
  const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : today;
  const [all, people, asks] = await Promise.all([openTaskRows(at), portalUsers(at), db ? listAsks(db, { limit: 200 }).catch(() => []) : Promise.resolve([])]);
  const ids = viewerIds(user, people);
  const mine = all.filter((t) => t.assignees.some((a) => ids.includes(a)));
  const s = projectTaskSections(mine, day, { skip: asks.map((a) => a.title), today, owner: user.role === 'owner' });
  return {
    ...s, date: day, today, matched: ids.length > 0, who: people.filter((p) => ids.includes(p.id)).map((p) => p.name).join(', '),
    airtableUrl: TASKS_URL, readAt: new Date().toISOString(),
  };
}
