// HQ "Tasks due" (Alex 2026-11-30: "400-500 tasks, unusable, too many", and a PM task "payroll due" that Ledger
// never mentioned; then: "not an entire new page"). One compact block on Today and on Needs you, no page of its own. The Airtable Tasks table (base appxqINt5XKw7a76A, table tblRBxm2N53331mIm: the "New Project Task
// Assigned" emails come from it; 496 rows on 2026-11-30, 359 open) is read here and only the viewer's open tasks are
// shown: Assignee (a link to Portal Users) = the HQ login, matched by email, then by name.
//   Groups (New York dates): Overdue · Today · This week (the next 7 days) · Later (later or no due date). The block
//   shows the first three; Later and Old tasks are only counted, with a link to the Airtable table for the full list.
//   Old tasks (collapsed): no due date and untouched 60+ days, or overdue 30+ days. "Untouched" = the Stage did not
//   change (Last Modified, which watches Stage only) and the row is that old: Last Updated cannot be used, a daily
//   automation rewrites Project Health on most rows (323 of 359 open rows were "updated" in November).
//   Done = Status Done in Airtable. Snooze = Due Date moved to tomorrow in Airtable. One tap each.
//   Agents: a task whose name says whose it is (bounce / reply-rate / new-campaign alerts → Atlas, replies → Echo,
//   automations → Riley, money → Ledger, …) carries that agent; the block lists the person's own tasks and folds the
//   agents' ones into one line ("86 alerts the agents watch"), opened with one tap.
//   Money tasks (payroll, invoices, taxes, bills, Xero): Ledger tells Alex in his Ledger chat 2 days before and on the
//   due date (ledgerTaskWatch, hourly, from 7 AM New York), once per task name + due date + step. Nothing is paid.
import type { Db } from '../db/pool.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { TASKS, TF, addDays, clientNames, nyDate } from './tasks.js';
import { agentMessageSafe } from './agentMessages.js';
import type { AgentName } from './agents.js';

/** Extra Tasks fields My tasks reads (IDs checked live 2026-11-30). */
export const MF = { assignee: 'fldajXwWvS8zusURS', created: 'fld6ALPNHEE6BXMMH', stageChanged: 'fldef8wGe7LUFVSkO' } as const;
/** Portal Users: Name and Email only (never the Password column). */
export const PORTAL_USERS = 'tbl8VWzIsWJYJfLUA';
export const PU = { name: 'fldeUgIKgDSvskRub', email: 'fldE01Huu5atFdpmX' } as const;
export const MY_TASK_GROUPS = ['overdue', 'today', 'week', 'later'] as const;
export type MyTaskGroup = (typeof MY_TASK_GROUPS)[number];
/** The full list lives in Airtable (the block links here). */
export const TASKS_URL = 'https://airtable.com/appxqINt5XKw7a76A/tblRBxm2N53331mIm';
export const MY_TASKS_LIMITS = { cacheMs: 60_000, usersCacheMs: 10 * 60_000, read: 1500, staleNoDueDays: 60, staleOverdueDays: 30, weekDays: 7 } as const;

export interface MyTask {
  id: string; name: string; client: string; due: string; status: string; stage: string; priority: string; notes: string;
  assignees: string[];
  /** When the task was last really touched: its Stage changed, else when it was made (ISO; '' = unknown). */
  touched: string;
  /** When the row was made (ISO; '' = unknown). */
  created?: string;
  /** The agent that watches it ('' = a person's own task). */
  agent: AgentName | '';
  money: boolean;
}
export interface GroupedTask extends MyTask { group: MyTaskGroup; old: boolean; daysLate: number }

const text = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? text(v[0]) : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
const DAY = 86_400_000;

// ---------- what kind of task ----------
const MONEY = /\b(payroll|invoices?|tax(es)?|bills?|irs|1099s?|w-?9|sales tax|quarterly estimates?|xero|reconcil\w*|bookkeeping|balance accounts|pay (?:the|rent|vendor|contractor)s?)\b/i;
/** A build or system job that only mentions money ("Finish PPC invoice automation") is not a money task. */
const BUILD = /\b(automation|automate|workflow|integration|flow|build|script|template|plan)\b/i;
/** Campaign alerts Airtable makes ("Increasing Bounce Rate - [Client] Accounting & Bookkeeping Firms …"): never money. */
const ALERT = /\b(bounce|paused campaign|campaign failed|reply rate|new campaign|60% review|replenish\w*)\b/i;
/** Payroll, invoices, taxes, bills, Xero: Ledger watches it. A campaign or list name in [brackets] never counts. Pure. */
export const isMoneyTask = (name: string): boolean => {
  const own = name.replace(/\[[^\]]*\]/g, ' ');
  return MONEY.test(own) && !BUILD.test(own) && !ALERT.test(name);
};
/** A person's own task: no agent, or a money task (Ledger only watches it; the person still does it). Pure. */
export const isOwnTask = (t: Pick<MyTask, 'agent' | 'money'>): boolean => !t.agent || t.money;

const ROUTES: [AgentName, RegExp][] = [
  // The campaign alerts Airtable makes (bounce, reply rate, failed, new campaign, 60% review): Atlas (and his bounce agent).
  ['Atlas', /\b(bounce|paused campaign|campaign failed|reply rate|new campaign|60% review|replenish\w*|top-?up)\b/i],
  // Sales items are Cole's, never Atlas's (Alex 2026-11-30, "Each agent has one job"): agreements, contracts, deals, Close won/lost.
  ['Cole', /\b(agreements?|contracts?|signed|deals?|dulcy sign|closed? won|marked won|won in close|closed? lost)\b/i],
  ['Echo', /\b(repl(y|ies)|replier|inbox manager|ooo|out of office|booked meeting)\b/i],
  ['Riley', /\b(n8n|make\.com|automations?|integrations?|webhooks?|sync|workflow|script|bug|broken|error|repair)\b/i],
  ['Atlas', /\b(warm ?up|inbox placement|deliverability|campaigns?)\b/i],
  ['Sienna', /\b(content|youtube|linkedin post|newsletter|reels?|clips?|thumbnail|instagram)\b/i],
  ['Cole', /\b(sales call|discovery call|call prep|proposal|closing call)\b/i],
  ['Scribe', /\b(copy|subject lines?|spintax)\b/i],
  ['Scout', /\b(lead list|icp|targeting|lookalikes?)\b/i],
];
/** The agent a task obviously belongs to ('' = not obvious: it stays a person's task). Money first (Ledger). Pure. */
export function agentFor(name: string): AgentName | '' {
  if (isMoneyTask(name)) return 'Ledger';
  for (const [a, re] of ROUTES) if (re.test(name)) return a;
  return '';
}

// ---------- grouping ----------
/** Group one task for a day (New York). Pure. */
export function groupTask(t: MyTask, now = new Date()): GroupedTask {
  const today = nyDate(now);
  const due = (t.due || '').slice(0, 10);
  const daysLate = due && due < today ? Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${due}T12:00:00Z`)) / DAY) : 0;
  const group: MyTaskGroup = !due ? 'later' : due < today ? 'overdue' : due === today ? 'today' : due <= addDays(today, MY_TASKS_LIMITS.weekDays) ? 'week' : 'later';
  const touched = Date.parse(t.touched);
  const untouchedDays = Number.isFinite(touched) ? (now.getTime() - touched) / DAY : Infinity;
  const old = (!due && untouchedDays >= MY_TASKS_LIMITS.staleNoDueDays) || daysLate >= MY_TASKS_LIMITS.staleOverdueDays;
  return { ...t, group, old, daysLate };
}

const PRIO: Record<string, number> = { Urgent: 0, High: 1, Medium: 2, Low: 3 };
const byDue = (a: GroupedTask, b: GroupedTask) => (a.due || '9999').localeCompare(b.due || '9999') || (PRIO[a.priority] ?? 4) - (PRIO[b.priority] ?? 4) || a.name.localeCompare(b.name);

export interface MyTasksView {
  groups: Record<MyTaskGroup, GroupedTask[]>; old: GroupedTask[];
  counts: { open: number; mine: number; agents: number; old: number; money: number; dueNow: number; byAgent: Record<string, number> };
}
/** Sort the viewer's open tasks into the four groups and Old tasks. Pure. */
export function groupMyTasks(tasks: MyTask[], now = new Date()): MyTasksView {
  const groups = { overdue: [], today: [], week: [], later: [] } as Record<MyTaskGroup, GroupedTask[]>;
  const old: GroupedTask[] = [];
  const byAgent: Record<string, number> = {};
  for (const t of tasks.map((x) => groupTask(x, now))) {
    (t.old ? old : groups[t.group]).push(t);
    if (t.agent) byAgent[t.agent] = (byAgent[t.agent] ?? 0) + 1;
  }
  for (const g of MY_TASK_GROUPS) groups[g].sort(byDue);
  // Overdue: the most recent first (what slipped yesterday matters more than last month).
  groups.overdue.sort((a, b) => a.daysLate - b.daysLate || byDue(a, b));
  old.sort((a, b) => b.touched.localeCompare(a.touched));
  const live = MY_TASK_GROUPS.flatMap((g) => groups[g]);
  return {
    groups, old,
    counts: {
      open: tasks.length, mine: tasks.filter(isOwnTask).length, agents: tasks.filter((t) => !isOwnTask(t)).length, old: old.length,
      money: tasks.filter((t) => t.money).length,
      // Due now: overdue + due today, the person's own (not an agent's, not old).
      dueNow: live.filter((t) => isOwnTask(t) && (t.group === 'overdue' || t.group === 'today')).length,
      byAgent,
    },
  };
}

// ---------- who is the viewer in Airtable ----------
export interface PortalUser { id: string; name: string; email: string }
const norm = (s: string) => s.trim().toLowerCase();
/** The Portal Users rows that are this HQ login: same email, else same full name, else the same first name (Josh = Joshua). Pure. */
export function viewerIds(user: Pick<HqUser, 'email' | 'name'>, people: PortalUser[]): string[] {
  const email = norm(user.email);
  const byEmail = people.filter((p) => p.email && norm(p.email) === email);
  if (byEmail.length) return byEmail.map((p) => p.id);
  const name = norm(user.name);
  const byName = name ? people.filter((p) => norm(p.name) === name) : [];
  if (byName.length) return byName.map((p) => p.id);
  // First names: "Josh" ↔ "Joshua Soriano", "alex@…" ↔ "Alexander Woung" (one match only, 3+ letters).
  const first = (name.split(/\s+/)[0] || email.split('@')[0].split(/[._-]/)[0]).replace(/[^a-z]/g, '');
  if (first.length < 3) return [];
  const loose = people.filter((p) => { const f = norm(p.name).split(/\s+/)[0].replace(/[^a-z]/g, ''); return f.length >= 3 && (f.startsWith(first) || first.startsWith(f)); });
  if (loose.length === 1) return [loose[0].id];
  // Portal Users also holds client contacts ("Alexis …" at a client): among several, the staff row wins (2026-11-30):
  // the same email domain as the login, else a dulcy.io address. Still only when that leaves exactly one.
  const domain = (e: string) => e.split('@')[1] ?? '';
  for (const d of [domain(email), 'dulcy.io']) {
    const staff = d ? loose.filter((p) => domain(norm(p.email)) === d) : [];
    if (staff.length === 1) return [staff[0].id];
  }
  return [];
}

// ---------- reads (cached) ----------
let usersCache: { at: number; data: Promise<PortalUser[]> } | null = null;
let taskCache: { at: number; data: Promise<MyTask[]> } | null = null;
export function _resetMyTasksCache() { usersCache = null; taskCache = null; }
/** After a write to the Tasks table (one tap, or an agent's safe write): the next read is fresh. */
export function dropTaskCache() { taskCache = null; }

export function portalUsers(at: Pick<HqAirtable, 'list'>, now = Date.now()): Promise<PortalUser[]> {
  if (usersCache && now - usersCache.at < MY_TASKS_LIMITS.usersCacheMs) return usersCache.data;
  const data = at.list(PORTAL_USERS, `{Name}!=''`, [PU.name, PU.email], 500).then((rows) => rows.map((r) => ({ id: r.id, name: text(r.fields[PU.name]), email: text(r.fields[PU.email]) })));
  usersCache = { at: now, data };
  data.catch(() => { if (usersCache?.data === data) usersCache = null; });
  return data;
}

export function toMyTask(r: AirtableRecord, clients: Map<string, string>): MyTask {
  const f = r.fields;
  const name = text(f[TF.name]) || 'Untitled task';
  const links = (k: string) => (Array.isArray(f[k]) ? (f[k] as unknown[]) : []).map((x) => (typeof x === 'string' ? x : String((x as any)?.id ?? ''))).filter(Boolean);
  const money = isMoneyTask(name);
  return {
    id: r.id, name, client: links(TF.client).map((x) => clients.get(x) ?? '').filter(Boolean).join(', '),
    due: text(f[TF.due]).slice(0, 10), status: text(f[TF.status]), stage: text(f[TF.stage]), priority: text(f[TF.priority]), notes: text(f[TF.notes]).slice(0, 1000),
    assignees: links(MF.assignee),
    touched: text(f[MF.stageChanged]) || text(f[MF.created]) || r.createdTime || '',
    created: text(f[MF.created]) || r.createdTime || '',
    agent: agentFor(name), money,
  };
}

/** Every open task (Status not Done, Stage not Completed), one shared read kept 60 seconds. */
export function openTaskRows(at: Pick<HqAirtable, 'list'>, refresh = false, now = Date.now()): Promise<MyTask[]> {
  if (taskCache && now - taskCache.at < (refresh ? 5_000 : MY_TASKS_LIMITS.cacheMs)) return taskCache.data;
  const data = (async () => {
    const [rows, names] = await Promise.all([
      at.list(TASKS, `AND({Status}!='Done',{Stage}!='Completed')`, [TF.name, TF.client, TF.stage, TF.due, TF.priority, TF.status, TF.notes, MF.assignee, MF.created, MF.stageChanged], MY_TASKS_LIMITS.read),
      clientNames(at),
    ]);
    return rows.map((r) => toMyTask(r, names)).filter((t) => t.status !== 'Done' && t.stage !== 'Completed');
  })();
  taskCache = { at: now, data };
  data.catch(() => { if (taskCache?.data === data) taskCache = null; });
  return data;
}

/** GET /my-tasks (the block's data): the viewer's open tasks, grouped. Members never see the Ledger tag (money is owner-only). */
export async function myTasks(at: Pick<HqAirtable, 'list'>, user: Pick<HqUser, 'email' | 'name' | 'role'>, opts: { refresh?: boolean } = {}, now = new Date()) {
  const [all, people] = await Promise.all([openTaskRows(at, opts.refresh), portalUsers(at)]);
  const ids = viewerIds(user, people);
  const mine = all.filter((t) => t.assignees.some((a) => ids.includes(a)))
    .map((t) => (user.role === 'owner' || t.agent !== 'Ledger' ? t : { ...t, agent: '' as const }));
  const view = groupMyTasks(mine, now);
  const unassigned = all.filter((t) => !t.assignees.length).length;
  return {
    ...view, matched: ids.length > 0, who: people.filter((p) => ids.includes(p.id)).map((p) => p.name).join(', '),
    // The whole table (the report Alex asked for): open, stale (old) and money tasks, everyone's.
    table: user.role === 'owner' ? tableCounts(all, now, unassigned) : undefined,
    today: nyDate(now), readAt: new Date().toISOString(), airtableUrl: TASKS_URL,
  };
}

/** Open / old / money counts for the whole Tasks table. Pure. */
export function tableCounts(all: MyTask[], now = new Date(), unassigned = all.filter((t) => !t.assignees.length).length) {
  const g = all.map((t) => groupTask(t, now));
  return { open: all.length, old: g.filter((t) => t.old).length, money: all.filter((t) => t.money).length, agents: all.filter((t) => !isOwnTask(t)).length, unassigned };
}

// ---------- write-back (one tap) ----------
const REC = /^rec[A-Za-z0-9]{14}$/;
/** The next Monday after today (New York), for "Not now → Monday". Pure. */
export function nextMonday(now = new Date()): string {
  const today = nyDate(now);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  return addDays(today, ((8 - dow) % 7) || 7);
}
/** The note a "Not mine" press leaves on the task (Alex 2026-11-30: "it marks them done in Airtable with a note"). Pure. */
export function notMineNote(by: string, agent: string, now = new Date(), old = ''): string {
  const line = `[${nyDate(now)}] Closed from HQ by ${by || 'HQ'}: not a person's task${agent ? ` (an alert ${agent} handles in HQ)` : ' (an agent alert)'}.`;
  return [line, old.trim()].filter(Boolean).join('\n\n').slice(0, 5000);
}
/**
 * Done → Status Done; snooze → Due Date tomorrow (or next Monday, until='monday'), New York; notmine (Alex 2026-11-30:
 * "Remove / not mine" on PM tasks that are really agent alerts) → Status Done with a note saying so. A person acts on
 * their own open tasks; the owner may also close an agent alert (any assignee) as not mine.
 */
export async function actOnMyTask(at: Pick<HqAirtable, 'list' | 'get' | 'update'>, user: Pick<HqUser, 'email' | 'name' | 'role'>, id: string, action: string, now = new Date(), opts: { until?: string } = {}): Promise<{ status: number; error?: string; due?: string }> {
  if (!REC.test(id)) return { status: 400, error: 'not a task id' };
  if (action !== 'done' && action !== 'snooze' && action !== 'notmine') return { status: 400, error: 'action must be done, snooze or notmine' };
  const r = await at.get(TASKS, id, [TF.name, TF.status, TF.stage, TF.notes, MF.assignee]);
  if (!r) return { status: 404, error: 'task not found' };
  const ids = viewerIds(user, await portalUsers(at));
  const assignees = (Array.isArray(r.fields[MF.assignee]) ? (r.fields[MF.assignee] as unknown[]) : []).map((x) => (typeof x === 'string' ? x : String((x as any)?.id ?? '')));
  const mine = assignees.some((a) => ids.includes(a));
  const agent = agentFor(text(r.fields[TF.name]));
  const ownerAlert = action === 'notmine' && user.role === 'owner' && !!agent && !isMoneyTask(text(r.fields[TF.name]));
  if (!mine && !ownerAlert) return { status: 403, error: 'this task is not assigned to you' };
  if (text(r.fields[TF.status]) === 'Done' || text(r.fields[TF.stage]) === 'Completed') return { status: 409, error: 'already done' };
  if (action === 'done') await at.update(TASKS, id, { [TF.status]: 'Done', [TF.stage]: 'Completed' });
  if (action === 'notmine') await at.update(TASKS, id, { [TF.status]: 'Done', [TF.stage]: 'Completed', [TF.notes]: notMineNote(user.name, agent === 'Ledger' ? '' : agent, now, String(r.fields[TF.notes] ?? '')) });
  const due = opts.until === 'monday' ? nextMonday(now) : addDays(nyDate(now), 1);
  if (action === 'snooze') await at.update(TASKS, id, { [TF.due]: due });
  taskCache = null;
  return { status: 200, ...(action === 'snooze' ? { due } : {}) };
}

// ---------- agent alerts (Alex 2026-11-30: "PM alert tasks go to the agent, not Alex") ----------
/** An alert an agent handles: the name says whose it is, and it is not a money task (those stay the person's). Pure. */
export const isAgentAlert = (t: Pick<MyTask, 'agent' | 'money'>): boolean => !!t.agent && !t.money;
const nameKey = (n: string) => n.toLowerCase().replace(/[\s\u00a0]+/g, ' ').replace(/\s*[-–—]\s*/g, ' - ').trim();
export interface AgentAlert { id: string; ids: string[]; name: string; client: string; due: string; created: string; copies: number; status: string; stage: string }
/** One agent's open alerts from the Tasks table, copies (same name) as one row, newest first. Pure. */
export function agentAlerts(all: MyTask[], agent: string): AgentAlert[] {
  const m = new Map<string, AgentAlert>();
  for (const t of all) {
    if (!isAgentAlert(t) || t.agent !== agent) continue;
    const k = nameKey(t.name);
    const g = m.get(k);
    const created = t.created || t.touched;
    if (g) { g.ids.push(t.id); g.copies++; if (created > g.created) Object.assign(g, { id: t.id, created, due: t.due || g.due }); }
    else m.set(k, { id: t.id, ids: [t.id], name: t.name, client: t.client, due: t.due, created, copies: 1, status: t.status, stage: t.stage });
  }
  return [...m.values()].sort((a, b) => b.created.localeCompare(a.created) || a.name.localeCompare(b.name));
}
/**
 * Alert copies to close (Alex 2026-11-30: "close duplicates and done ones"): of the open alerts with the same name, the
 * newest stays and the others close; an alert for a client that is no longer active closes. Pure.
 */
export function alertCleanup(all: MyTask[], activeClients?: Set<string>): { id: string; name: string; why: string }[] {
  const out: { id: string; name: string; why: string }[] = [];
  const groups = new Map<string, MyTask[]>();
  for (const t of all) { if (!isAgentAlert(t)) continue; const k = nameKey(t.name); groups.set(k, [...(groups.get(k) ?? []), t]); }
  for (const g of groups.values()) {
    const sorted = [...g].sort((a, b) => (b.created || b.touched).localeCompare(a.created || a.touched) || b.id.localeCompare(a.id));
    const [keep, ...rest] = sorted;
    for (const t of rest) out.push({ id: t.id, name: t.name, why: `duplicate of ${keep.id}` });
    if (activeClients && keep.client && keep.client.split(', ').every((c) => !activeClients.has(c))) out.push({ id: keep.id, name: keep.name, why: `client not active (${keep.client})` });
  }
  return out;
}

// ---------- Ledger watches money tasks ----------
export type HeadsUpStep = 'soon' | 'due';
/** Which heads-up a money task gets today: 'soon' from 2 days before (until the day before), 'due' on the day. Pure. */
export function headsUpStep(due: string, now = new Date()): HeadsUpStep | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return null;
  const today = nyDate(now);
  if (due === today) return 'due';
  if (due > today && due <= addDays(today, 2)) return 'soon';
  return null;
}
const nyHour = (d: Date) => Number(d.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false })) % 24;
const dayLabel = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Ledger's heads-up text. Pure. */
export function headsUpText(name: string, due: string, step: HeadsUpStep, copies: number, today: string): string {
  const when = step === 'due' ? `is due today (${dayLabel(due)})` : due === addDays(today, 1) ? `is due tomorrow (${dayLabel(due)})` : `is due in 2 days (${dayLabel(due)})`;
  const dup = copies > 1 ? ` It is in the PM tasks ${copies} times; tick one done and the others too.` : '';
  // Payroll (2026-11-30): Ledger posts a Wise Pay card on the day; nothing is paid before Alex's tap.
  const tail = /\bpayroll\b/i.test(name)
    ? 'On the day I put a Wise Pay card in this chat; nothing is paid before your tap. Already done? Tell me and I\'ll mark it done.'
    : 'I don\'t pay or send anything; tell me if you want the numbers first, or tell me when it\'s done and I\'ll mark it.';
  return `Heads-up: "${name}" ${when}.${dup}\nIt's in HQ → Needs you → Tasks due. ${tail}`;
}

/**
 * Once an hour (agentWatch), from 7 AM New York: each open money task due today or within 2 days → one Ledger chat
 * message to the owner. Copies of the same task (same name + due date, e.g. two "Submit Payroll" rows) are one message.
 * Dedupe: name + due date + step, so it is said once 2 days before (or the day before, if that run was missed) and once
 * on the day. A snoozed task (new due date) is told again for the new date. Returns how many were posted.
 */
export async function ledgerTaskWatch(db: Db, at: Pick<HqAirtable, 'list'>, now = new Date(), post = agentMessageSafe): Promise<number> {
  if (nyHour(now) < 7) return 0;
  const today = nyDate(now);
  const due = new Map<string, { name: string; due: string; step: HeadsUpStep; copies: number }>();
  for (const t of await openTaskRows(at)) {
    if (!t.money) continue;
    const step = headsUpStep(t.due, now);
    if (!step) continue;
    const key = `${t.name.toLowerCase().replace(/\s+/g, ' ').trim()}|${t.due}|${step}`;
    const g = due.get(key);
    if (g) g.copies++; else due.set(key, { name: t.name, due: t.due, step, copies: 1 });
  }
  let posted = 0;
  for (const [key, g] of due) {
    const r = await post(db, 'Ledger', headsUpText(g.name, g.due, g.step, g.copies, today), { kind: g.step === 'due' ? 'needs_you' : 'update', link: 'needs', dedupeKey: `ledger-task:${key}`.slice(0, 180) }, now);
    posted += r.length;
  }
  return posted;
}
