// Agents do routine work themselves (Alex 2026-11-30). Alex asked Ledger "I already submitted payroll, mark those tasks
// complete" and got "I can't mark that done from this chat because I can only read Airtable tables". Alex: "these agents
// should be able to do everything like a real employee."
//
// SAFE WRITES on low-risk INTERNAL records, done by the agent in chat with no approval card:
//   update_pm_task         an Airtable PM task (Tasks tblRBxm2N53331mIm): done, snoozed (new due date) or reassigned;
//   update_my_task         the agent's OWN HQ task (hq_agent_tasks): status, progress note, steps, due date;
//   add_note               a note on a client (Workspace IDs) or a Lead List record: an Airtable record COMMENT, never a
//                          field change (internal, nothing a client sees, removable);
//   close_duplicate_alert  an agent alert in the PM tasks that repeats another open one with the same name → Done;
//   undo_write             reverses one of these from the same chat.
// Every write is logged (hq_agent_writes: which agent, for whom, what, which record, the value before and after) plus
// one Activity Log row, and every one can be undone (the old value is kept; a note's comment is deleted).
//
// Everything else stays behind Alex's one-tap card (RULES.md non-negotiable 1): sending, spending money or credits,
// deleting, changing a client-facing record, launching or pausing. No tool here does any of that.
// Members (Josh): only PM tasks assigned to them (done / snooze), their notes, and undo of their own writes.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import type { HqUser } from './auth.js';
import type { AgentName } from './agents.js';
import { OWNER_ONLY } from './agents.js';
import { TASKS, TF, addDays, nyDate } from './tasks.js';
import { MF, agentFor, dropTaskCache, isMoneyTask, openTaskRows, portalUsers, viewerIds, type MyTask } from './myTasks.js';
import { upsertAgentTask, isTaskStatus, TASK_STATUSES } from './agentTasks.js';
import { logActivity } from '../activity.js';
import { publishWrite } from './live.js';
// Shared agent memory (Alex 2026-12-11): remember is a safe internal write (logged, undoable, never client-facing).
import { REMEMBER_TOOL, addMemory } from './agentMemory.js';

/** Airtable as the writes need it. comment / deleteComment are on the real client (providers/airtable.ts). */
export type WriteAirtable = Pick<AirtableClient, 'list' | 'get' | 'update'> & Partial<Pick<AirtableClient, 'create' | 'comment' | 'deleteComment'>>;
export interface WriteCtx { db: Db; at?: WriteAirtable; cfg: Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>; user: Pick<HqUser, 'id' | 'email' | 'name' | 'role'>; agent: AgentName; threadId: number; /** Tests: the clock (default now). */ now?: Date }

export const WRITE_LIMITS = { tasksPerCall: 5, noteMax: 2000, snoozeMaxDays: 60, undoDays: 7 } as const;
export const CLIENTS_TABLE = 'tblcjRBGJEWh5KgOt';
export const LEAD_LISTS_TABLE = 'tblVOg9BkPOMmnitt';
const REC = /^rec[A-Za-z0-9]{14}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** What a write did, kept to undo it. */
export type UndoSpec =
  | { kind: 'airtable'; table: string; record: string; fields: Record<string, unknown> }
  | { kind: 'agent_task'; id: number; status: string; note: string; due: string | null; progress: { step: number; total: number; label: string } | null }
  | { kind: 'comment'; table: string; record: string; comment: string }
  | { kind: 'memory'; id: number };

export interface WriteRow { id: number; agent: string; action: string; target: string; label: string; before: unknown; after: unknown; at: string; undone: boolean }

// ---------- the tools the model sees ----------
export const WRITE_TOOLS = [
  {
    name: 'update_pm_task',
    description: 'Do it yourself, no card: mark Airtable PM tasks (the Tasks table) done, snooze them (new due date, default tomorrow) or reassign them to a person. Give task_ids (rec…, from airtable_lookup on "tasks") or search words in the task name (open tasks only; at most 5 may match, e.g. "payroll"). Logged and undoable.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['done', 'snooze', 'reassign'] },
        task_ids: { type: 'array', items: { type: 'string' }, maxItems: 5 },
        search: { type: 'string', description: 'Words that are all in the task name (open tasks only)' },
        until: { type: 'string', description: 'snooze: the new due date YYYY-MM-DD (default tomorrow, New York)' },
        assignee: { type: 'string', description: 'reassign: the person (name as in Airtable Portal Users, e.g. "Josh")' },
      },
      required: ['action'], additionalProperties: false,
    },
  },
  {
    name: 'update_my_task',
    description: 'Update one of YOUR OWN HQ tasks (agent_todo shows them as "HQ task #id"): status, one-line progress note, real steps, due date. Logged and undoable.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'integer' },
        status: { type: 'string', enum: [...TASK_STATUSES] },
        note: { type: 'string', description: 'One line: where it is now' },
        progress: { type: 'object', properties: { step: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 1 }, label: { type: 'string' } }, required: ['step', 'total'], additionalProperties: false },
        due: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['task_id'], additionalProperties: false,
    },
  },
  {
    name: 'add_note',
    description: 'Add an internal note to a client (Workspace IDs) or a Lead List record in Airtable, as a record comment (no field changes; clients never see it). Give record_id (rec…) or a name to find it (exactly one must match). Logged and undoable.',
    input_schema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['client', 'lead_list'] }, record_id: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' } },
      required: ['kind', 'note'], additionalProperties: false,
    },
  },
  {
    name: 'close_duplicate_alert',
    description: 'Close an agent alert in the PM tasks (bounce, reply rate, campaign failed, new campaign, …) that repeats another OPEN alert with the same name: task_id is set Done with a note naming duplicate_of. Logged and undoable.',
    input_schema: { type: 'object', properties: { task_id: { type: 'string' }, duplicate_of: { type: 'string' } }, required: ['task_id', 'duplicate_of'], additionalProperties: false },
  },
  {
    name: 'undo_write',
    description: 'Undo one of the safe writes made in this chat (its write id, from the earlier result), within 7 days.',
    input_schema: { type: 'object', properties: { write_id: { type: 'integer' } }, required: ['write_id'], additionalProperties: false },
  },
  REMEMBER_TOOL,
] as const;
export const WRITE_TOOL_NAMES: string[] = WRITE_TOOLS.map((t) => t.name);

/** What the agent is told about writes. Pure. */
export function writesGuide(on: boolean, owner: boolean): string {
  if (!on) return 'Safe writes: not here (a question from Ada or a phone call). Say in one line what you would change; it is done when the owner asks in his own chat.';
  return ['Safe writes (Alex 2026-11-30: "these agents should be able to do everything like a real employee"):',
    '- Do routine internal work yourself, at once, no card: update_pm_task (PM task done / snooze / reassign), update_my_task (your own HQ task), add_note (internal note on a client or lead list), close_duplicate_alert. Then say it is done, with the record names.',
    '- When Alex says he already did something (e.g. "I submitted payroll, mark those tasks complete"), find the tasks and mark them done. Never answer "I can only read".',
    '- remember: save what Alex told you, a decision or something still open to your memory (shared with your routine runs). Internal, logged, undoable.',
    '- Each write is logged with its write id; if Alex says "undo that", use undo_write.',
    owner ? '' : '- As a member you may only mark your own PM tasks done or snoozed, and add notes.',
    '- Sending, spending money or credits, deleting, changing a client-facing record, launching or pausing: never from these tools. Post or name ONE card for Alex\'s tap instead.'].filter(Boolean).join('\n');
}

// ---------- helpers ----------
const txt = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? txt(v[0]) : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
const links = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => (typeof x === 'string' ? x : String((x as any)?.id ?? ''))).filter(Boolean);
const needAt = (at?: WriteAirtable): WriteAirtable => { if (!at) throw new Error('The database is not connected on this server (no API key)'); return at; };
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const owner = (c: WriteCtx) => c.user.role === 'owner';

export async function logWrite(c: WriteCtx, w: { action: string; target: string; label: string; before: unknown; after: unknown; undo: UndoSpec | null }): Promise<number> {
  const id = Number((await c.db.query(`INSERT INTO hq_agent_writes (agent, user_id, by_name, thread_id, action, target, label, before, after, undo) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [c.agent, c.user.id, c.user.name.slice(0, 80), c.threadId, w.action, w.target.slice(0, 200), w.label.slice(0, 200), JSON.stringify(w.before ?? null), JSON.stringify(w.after ?? null), w.undo ? JSON.stringify(w.undo) : null])).rows[0].id);
  // The Activity Log row (best effort: the HQ log above is the record).
  if (c.at?.create) await logActivity(c.cfg, { event: `${c.agent} (for ${c.user.name}): ${w.action.replace(/_/g, ' ')}: ${w.label}`.slice(0, 250), type: 'Info', agent: c.agent as any, details: `HQ write #${id} · ${w.target} · before ${JSON.stringify(w.before ?? null).slice(0, 300)} · after ${JSON.stringify(w.after ?? null).slice(0, 300)}` }, c.at as Pick<AirtableClient, 'create' | 'list'>).catch(() => undefined);
  return id;
}

const TASK_FIELDS = [TF.name, TF.status, TF.stage, TF.due, TF.notes, MF.assignee];
interface PmTask { id: string; name: string; status: string; stage: string; due: string; notes: string; assignees: string[] }
const pm = (r: AirtableRecord): PmTask => ({ id: r.id, name: txt(r.fields[TF.name]) || 'Untitled task', status: txt(r.fields[TF.status]), stage: txt(r.fields[TF.stage]), due: txt(r.fields[TF.due]).slice(0, 10), notes: txt(r.fields[TF.notes]), assignees: links(r.fields[MF.assignee]) });
const isOpen = (t: Pick<PmTask, 'status' | 'stage'>) => t.status !== 'Done' && t.stage !== 'Completed';

/** The PM tasks a call names: by id, or the open tasks whose name has every search word (at most 5). */
async function pickTasks(c: WriteCtx, input: any): Promise<PmTask[]> {
  const at = needAt(c.at);
  const ids = Array.isArray(input?.task_ids) ? [...new Set((input.task_ids as unknown[]).map(String))] : [];
  if (ids.length) {
    if (ids.length > WRITE_LIMITS.tasksPerCall) throw new Error(`at most ${WRITE_LIMITS.tasksPerCall} tasks per call`);
    const bad = ids.find((x) => !REC.test(x));
    if (bad) throw new Error(`"${bad.slice(0, 30)}" is not a task id (rec…)`);
    const out: PmTask[] = [];
    for (const id of ids) { const r = await at.get(TASKS, id, TASK_FIELDS); if (!r) throw new Error(`task ${id} not found`); out.push(pm(r)); }
    return out;
  }
  const words = String(input?.search ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) throw new Error('give task_ids or search words');
  const open: MyTask[] = await openTaskRows(at, true);
  const hits = open.filter((t) => words.every((w) => t.name.toLowerCase().includes(w)));
  if (!hits.length) throw new Error(`no open PM task has "${words.join(' ')}" in its name`);
  if (hits.length > WRITE_LIMITS.tasksPerCall) throw new Error(`${hits.length} open tasks match "${words.join(' ')}"; be more specific or give task_ids: ${hits.slice(0, 8).map((t) => `${t.name} (${t.id}, due ${t.due || 'none'})`).join('; ')}`);
  return hits.map((t) => ({ id: t.id, name: t.name, status: t.status, stage: t.stage, due: t.due, notes: t.notes, assignees: t.assignees }));
}

/** A member may only touch PM tasks assigned to them. */
async function checkMine(c: WriteCtx, tasks: PmTask[]): Promise<void> {
  if (owner(c)) return;
  const me = viewerIds(c.user, await portalUsers(needAt(c.at)));
  const other = tasks.find((t) => !t.assignees.some((a) => me.includes(a)));
  if (other) throw new Error(`"${other.name}" is not assigned to you: only the owner can change it`);
}

// ---------- update_pm_task ----------
async function updatePmTask(c: WriteCtx, input: any) {
  const at = needAt(c.at);
  const action = String(input?.action ?? '');
  if (!['done', 'snooze', 'reassign'].includes(action)) throw new Error('action must be done, snooze or reassign');
  if (action === 'reassign' && !owner(c)) throw new Error('only the owner can reassign a PM task');
  const tasks = await pickTasks(c, input);
  await checkMine(c, tasks);
  const today = nyDate(c.now ?? new Date());
  let until = '';
  if (action === 'snooze') {
    until = String(input?.until ?? '').trim() || addDays(today, 1);
    if (!YMD.test(until) || until <= today || until > addDays(today, WRITE_LIMITS.snoozeMaxDays)) throw new Error(`until must be a date after today and at most ${WRITE_LIMITS.snoozeMaxDays} days out (YYYY-MM-DD)`);
  }
  let person: { id: string; name: string } | null = null;
  if (action === 'reassign') {
    const want = String(input?.assignee ?? '').trim().toLowerCase();
    if (!want) throw new Error('assignee: the person to give it to');
    const people = await portalUsers(at);
    const exact = people.filter((p) => p.name.toLowerCase() === want || p.email.toLowerCase() === want);
    const loose = exact.length ? exact : people.filter((p) => p.name.toLowerCase().split(/\s+/)[0].startsWith(want.split(/\s+/)[0]) && want.split(/\s+/)[0].length >= 3);
    if (loose.length !== 1) throw new Error(loose.length ? `${loose.length} people match "${want}": ${loose.map((p) => p.name).join(', ')}` : `no one called "${want}" in the team list`);
    person = { id: loose[0].id, name: loose[0].name };
  }
  const done: { write: number; task: string; id: string; change: string }[] = [];
  const skipped: string[] = [];
  for (const t of tasks) {
    if (!isOpen(t)) { skipped.push(`${t.name}: already done`); continue; }
    let fields: Record<string, unknown>; let before: Record<string, unknown>; let change: string;
    if (action === 'done') { fields = { [TF.status]: 'Done', [TF.stage]: 'Completed' }; before = { [TF.status]: t.status || null, [TF.stage]: t.stage || null }; change = 'marked done'; }
    else if (action === 'snooze') { fields = { [TF.due]: until }; before = { [TF.due]: t.due || null }; change = `due ${t.due || 'none'} → ${until}`; }
    else { fields = { [MF.assignee]: [person!.id] }; before = { [MF.assignee]: t.assignees }; change = `assigned to ${person!.name}`; }
    await at.update(TASKS, t.id, fields);
    const write = await logWrite(c, { action: `pm_task_${action}`, target: `airtable:${TASKS}/${t.id}`, label: t.name, before, after: fields, undo: { kind: 'airtable', table: TASKS, record: t.id, fields: before } });
    done.push({ write, task: t.name, id: t.id, change });
  }
  dropTaskCache();
  return {
    source: 'Tasks (written)', data: { changed: done, skipped, note: 'Done. Each change has a write id; undo_write reverses it.' },
    note: done.length ? `${done.length} PM task${done.length === 1 ? '' : 's'} ${action === 'done' ? 'marked done' : action === 'snooze' ? 'snoozed' : 'reassigned'}` : 'nothing changed',
  };
}

// ---------- update_my_task ----------
async function updateMyTask(c: WriteCtx, input: any) {
  const id = Number(input?.task_id);
  if (!Number.isInteger(id) || id <= 0) throw new Error('task_id: the HQ task number');
  const row = (await c.db.query(`SELECT id, agent, title, source_key, status, progress_note, to_char(due_date,'YYYY-MM-DD') AS due, progress_step, progress_total, progress_label FROM hq_agent_tasks WHERE id=$1`, [id])).rows[0];
  if (!row) throw new Error(`HQ task #${id} not found`);
  if (row.agent !== c.agent) throw new Error(`HQ task #${id} is ${row.agent}'s, not yours: only ${row.agent} updates it`);
  if (OWNER_ONLY.includes(row.agent) && !owner(c)) throw new Error('owner only');
  if (input?.status !== undefined && !isTaskStatus(input.status)) throw new Error(`status must be one of ${TASK_STATUSES.join(', ')}`);
  if (input?.due !== undefined && !YMD.test(String(input.due))) throw new Error('due: YYYY-MM-DD');
  if (input?.status === undefined && input?.note === undefined && input?.progress === undefined && input?.due === undefined) throw new Error('nothing to change: give status, note, progress or due');
  let key = String(row.source_key ?? '');
  if (!key) { key = `hq-task:${id}`; await c.db.query(`UPDATE hq_agent_tasks SET source_key=$2 WHERE id=$1 AND source_key IS NULL`, [id, key]); }
  const before = { status: String(row.status), note: String(row.progress_note ?? ''), due: row.due ?? null, progress: row.progress_total ? { step: Number(row.progress_step), total: Number(row.progress_total), label: String(row.progress_label ?? '') } : null };
  const r = await upsertAgentTask(c.db, {
    agent: row.agent, key, title: row.title,
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.note !== undefined ? { note: String(input.note) } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
    ...(input.due !== undefined ? { due: String(input.due) } : {}),
  });
  if ('error' in r) throw new Error(r.error);
  const after = { status: input.status, note: input.note, due: input.due, progress: input.progress };
  const write = await logWrite(c, { action: 'agent_task_update', target: `hq_agent_tasks/${id}`, label: `HQ task #${id}: ${row.title}`, before, after, undo: { kind: 'agent_task', id, ...before } });
  return { source: 'HQ agent task lists (written)', data: { write, task: `HQ task #${id}`, title: row.title, status: r.status, changed: r.changed }, note: `HQ task #${id} updated` };
}

// ---------- add_note ----------
async function addNote(c: WriteCtx, input: any) {
  const at = needAt(c.at);
  if (!at.comment) throw new Error('notes need the database connection on the server');
  const kind = input?.kind === 'lead_list' ? 'lead_list' : input?.kind === 'client' ? 'client' : '';
  if (!kind) throw new Error('kind must be client or lead_list');
  const note = String(input?.note ?? '').replace(/\r/g, '').trim().slice(0, WRITE_LIMITS.noteMax);
  if (note.length < 2) throw new Error('the note is empty');
  const table = kind === 'client' ? CLIENTS_TABLE : LEAD_LISTS_TABLE;
  const nameField = kind === 'client' ? 'Name' : 'Name of the Lead List';
  let rec = String(input?.record_id ?? '').trim();
  let label = '';
  if (rec) {
    if (!REC.test(rec)) throw new Error('record_id looks like rec…');
    const r = (await at.list(table, `RECORD_ID()='${rec}'`, [nameField], 1, { byName: true }))[0];
    if (!r) throw new Error(`no ${kind === 'client' ? 'client' : 'lead list'} ${rec}`);
    label = txt(r.fields[nameField]) || rec;
  } else {
    const want = String(input?.name ?? '').trim().toLowerCase().replace(/['"\\]/g, '').slice(0, 80);
    if (!want) throw new Error('give record_id or name');
    const rows = await at.list(table, `FIND('${want}', LOWER({${nameField}}))`, [nameField, ...(kind === 'client' ? ['Status'] : [])], 20, { byName: true });
    const exact = rows.filter((r) => txt(r.fields[nameField]).toLowerCase() === want);
    const active = rows.filter((r) => txt(r.fields.Status) === 'Active');
    const pick = exact.length === 1 ? exact : rows.length === 1 ? rows : active.length === 1 && kind === 'client' ? active : [];
    if (pick.length !== 1) throw new Error(rows.length ? `${rows.length} match "${want}": ${rows.slice(0, 6).map((r) => `${txt(r.fields[nameField])} (${r.id})`).join(', ')}; give record_id` : `no ${kind === 'client' ? 'client' : 'lead list'} named "${want}"`);
    rec = pick[0].id; label = txt(pick[0].fields[nameField]) || rec;
  }
  const text = `[${c.agent} via HQ, for ${c.user.name}] ${note}`;
  const comment = await at.comment(table, rec, text);
  const write = await logWrite(c, { action: `note_${kind}`, target: `airtable:${table}/${rec}`, label, before: null, after: { comment, text }, undo: { kind: 'comment', table, record: rec, comment } });
  return { source: `${kind === 'client' ? 'Client records' : 'Lead Lists'} (comment added)`, data: { write, record: rec, name: label, note: text }, note: `note added to ${label}` };
}

// ---------- close_duplicate_alert ----------
async function closeDuplicate(c: WriteCtx, input: any) {
  const at = needAt(c.at);
  const id = String(input?.task_id ?? ''); const dup = String(input?.duplicate_of ?? '');
  if (!REC.test(id) || !REC.test(dup)) throw new Error('task_id and duplicate_of are PM task ids (rec…)');
  if (id === dup) throw new Error('a task cannot duplicate itself');
  const [a, b] = await Promise.all([at.get(TASKS, id, TASK_FIELDS), at.get(TASKS, dup, TASK_FIELDS)]);
  if (!a || !b) throw new Error('task not found');
  const t = pm(a); const o = pm(b);
  await checkMine(c, [t, o]);
  if (!isOpen(t)) throw new Error(`"${t.name}" is already done`);
  if (!isOpen(o)) throw new Error(`"${o.name}" is done: close a duplicate only against an open alert`);
  if (norm(t.name) !== norm(o.name)) throw new Error(`not the same alert: "${t.name}" vs "${o.name}"`);
  if (!agentFor(t.name) || isMoneyTask(t.name)) throw new Error(`"${t.name}" is not an agent alert; use update_pm_task for a person's task`);
  const stamp = `Closed as a duplicate of ${dup} by ${c.agent} (HQ, for ${c.user.name}), ${nyDate(c.now ?? new Date())}.`;
  const fields = { [TF.status]: 'Done', [TF.stage]: 'Completed', [TF.notes]: t.notes ? `${t.notes}\n${stamp}` : stamp };
  const before = { [TF.status]: t.status || null, [TF.stage]: t.stage || null, [TF.notes]: t.notes || null };
  await at.update(TASKS, id, fields);
  dropTaskCache();
  const write = await logWrite(c, { action: 'alert_closed_duplicate', target: `airtable:${TASKS}/${id}`, label: t.name, before, after: fields, undo: { kind: 'airtable', table: TASKS, record: id, fields: before } });
  return { source: 'Tasks (written)', data: { write, closed: id, name: t.name, kept_open: dup }, note: `duplicate alert closed` };
}

/** remember: one line in the agent's own memory (agentMemory.ts). From the owner it is what Alex said (source alex). */
async function rememberLine(c: WriteCtx, input: any): Promise<{ source: string; data: unknown; note: string }> {
  const kind = String(input?.kind ?? '');
  if (!['learned', 'decided', 'open'].includes(kind)) throw new Error('kind must be learned, decided or open');
  const replaces = Number(input?.replaces);
  const id = await addMemory(c.db, { agent: c.agent, source: owner(c) ? 'alex' : 'chat', kind: kind as 'learned', title: String(input?.title ?? ''), detail: String(input?.detail ?? ''), refs: { thread: c.threadId, by: c.user.name }, supersedes: Number.isInteger(replaces) && replaces > 0 ? replaces : undefined, at: c.now });
  const label = `${kind}: ${String(input?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 150)}`;
  const write = await logWrite(c, { action: 'remember', target: `agent_memory #${id}`, label, before: null, after: { id, kind, title: input?.title, replaces: replaces || undefined }, undo: { kind: 'memory', id } });
  return { source: 'Memory (written)', data: { write, memory: id, saved: label }, note: `remembered #${id}` };
}

// ---------- undo ----------
export async function undoWrite(c: Pick<WriteCtx, 'db' | 'at' | 'user'> & { threadId?: number }, writeId: number): Promise<{ ok: true; label: string } | { ok: false; error: string }> {
  const w = (await c.db.query(`SELECT * FROM hq_agent_writes WHERE id=$1`, [writeId])).rows[0];
  if (!w) return { ok: false, error: `no write #${writeId}` };
  if (c.user.role !== 'owner' && Number(w.user_id) !== c.user.id) return { ok: false, error: 'not your write' };
  if (c.threadId !== undefined && c.user.role !== 'owner' && Number(w.thread_id) !== c.threadId) return { ok: false, error: 'that write was made in another chat' };
  if (w.undone_at) return { ok: false, error: `write #${writeId} was already undone` };
  if (Date.now() - new Date(w.created_at).getTime() > WRITE_LIMITS.undoDays * 86_400_000) return { ok: false, error: `write #${writeId} is older than ${WRITE_LIMITS.undoDays} days` };
  const u = w.undo as UndoSpec | null;
  if (!u) return { ok: false, error: `write #${writeId} cannot be undone` };
  const claimed = await c.db.query(`UPDATE hq_agent_writes SET undone_at=now(), undone_by=$2 WHERE id=$1 AND undone_at IS NULL`, [writeId, c.user.name.slice(0, 80)]);
  if (!claimed.rowCount) return { ok: false, error: 'already undone' };
  try {
    if (u.kind === 'airtable') { await needAt(c.at as WriteAirtable).update(u.table, u.record, u.fields); dropTaskCache(); if (u.table === 'tblcSzvicm3wivvhh') publishWrite(`/hq/api/content/${u.record}`); }
    else if (u.kind === 'memory') { await c.db.query(`UPDATE agent_memory SET superseded_by=NULL WHERE superseded_by=$1`, [u.id]); await c.db.query(`DELETE FROM agent_memory WHERE id=$1`, [u.id]); }
    else if (u.kind === 'comment') { const at = needAt(c.at as WriteAirtable); if (!at.deleteComment) throw new Error('no database connection'); await at.deleteComment(u.table, u.record, u.comment); }
    else {
      const row = (await c.db.query(`SELECT agent, title, source_key FROM hq_agent_tasks WHERE id=$1`, [u.id])).rows[0];
      if (!row) throw new Error('the HQ task is gone');
      const r = await upsertAgentTask(c.db, { agent: row.agent, key: row.source_key, title: row.title, status: u.status as any, note: u.note, due: u.due, progress: u.progress });
      if ('error' in r) throw new Error(r.error);
    }
  } catch (e) {
    await c.db.query(`UPDATE hq_agent_writes SET undone_at=NULL, undone_by=NULL WHERE id=$1`, [writeId]);
    return { ok: false, error: String((e as Error).message ?? e).slice(0, 200) };
  }
  return { ok: true, label: String(w.label) };
}

/** The safe writes, newest first (HQ: who did what to which record). */
export async function listWrites(db: Db, opts: { agent?: string; limit?: number } = {}): Promise<WriteRow[]> {
  const r = await db.query(`SELECT id, agent, action, target, label, before, after, created_at, undone_at FROM hq_agent_writes WHERE ($1::text IS NULL OR agent=$1) ORDER BY id DESC LIMIT $2`, [opts.agent ?? null, Math.min(200, opts.limit ?? 50)]);
  return r.rows.map((x) => ({ id: Number(x.id), agent: x.agent, action: x.action, target: x.target, label: x.label, before: x.before, after: x.after, at: new Date(x.created_at).toISOString(), undone: !!x.undone_at }));
}

/** One safe-write tool call from chat. Throws a plain error the agent can read. */
export async function runWriteTool(c: WriteCtx, name: string, input: any): Promise<{ source: string; data: unknown; note: string }> {
  switch (name) {
    case 'update_pm_task': return updatePmTask(c, input);
    case 'update_my_task': return updateMyTask(c, input);
    case 'add_note': return addNote(c, input);
    case 'remember': return rememberLine(c, input);
    case 'close_duplicate_alert': {
      if (!owner(c)) throw new Error('only the owner\'s chat closes duplicate alerts');
      return closeDuplicate(c, input);
    }
    case 'undo_write': {
      const r = await undoWrite(c, Number(input?.write_id));
      if (!r.ok) throw new Error(r.error);
      return { source: 'HQ write log', data: { undone: Number(input?.write_id), what: r.label }, note: `undid write #${Number(input?.write_id)}` };
    }
  }
  throw new Error(`unknown write tool ${name}`);
}
