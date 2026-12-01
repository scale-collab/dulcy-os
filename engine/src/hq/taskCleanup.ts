// Why does Atlas show ~100 open tasks? (Alex 2026-11-30: "find out why; close duplicates and done ones.")
// HQ's own task table (hq_agent_tasks) gains rows from generators that open a task per campaign, per plan and per
// bounce check. Two leaks kept them open:
//   1. "Plan next campaign for <client>" (plan-next:<campaign>) closed only when a plan started; a campaign that ended,
//      was paused for good or left Airtable without a next plan kept its task forever.
//   2. The same work opened twice under different keys (same agent, same title, same client): both stayed open.
// taskCleanup closes those (never deletes): done, with a note saying why. atlas.tasks runs it on every run; the CLI
// `agent-tasks-cleanup` prints the open tasks per agent and kind, and what it closes (--apply to close).
// 2026-11-30 one-time steps there: Atlas's sales tasks move to Cole; the per-inbox rest tasks close into one.
import type { Db } from '../db/pool.js';

export interface OpenTaskRow { id: number; agent: string; key: string; title: string; client: string; status: string; updated: string }
export interface CloseLine { id: number; agent: string; title: string; why: string }

const kindOf = (key: string) => String(key ?? '').split(':')[0].toLowerCase();
const norm = (s: string) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Which open tasks to close. `liveCampaigns` = the Airtable campaign ids that are Active and under 100% sent (null =
 * not read: the plan-next rule is skipped). Duplicates: same agent + title + client, the most recently updated stays;
 * a campaign plan (plan:<id>) is its own plan and never a duplicate. Pure.
 */
export function cleanupPlan(open: OpenTaskRow[], liveCampaigns: Set<string> | null): CloseLine[] {
  const out: CloseLine[] = [];
  const closing = new Set<number>();
  if (liveCampaigns) {
    for (const t of open) {
      if (kindOf(t.key) !== 'plan-next') continue;
      const id = t.key.slice('plan-next:'.length);
      if (!liveCampaigns.has(id)) { out.push({ id: t.id, agent: t.agent, title: t.title, why: 'the campaign is no longer active (ended, paused or gone)' }); closing.add(t.id); }
    }
  }
  const groups = new Map<string, OpenTaskRow[]>();
  for (const t of open) {
    if (closing.has(t.id) || kindOf(t.key) === 'plan' || t.status === 'waiting_alex') continue;
    const k = `${t.agent}|${norm(t.title)}|${norm(t.client)}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const [keep, ...rest] = [...g].sort((a, b) => b.updated.localeCompare(a.updated) || b.id - a.id);
    for (const t of rest) out.push({ id: t.id, agent: t.agent, title: t.title, why: `a duplicate of #${keep.id}` });
  }
  return out;
}

// ---------- One-time steps (Alex 2026-11-30), run by `agent-tasks-cleanup --apply` ----------
/** Sales words: agreements, contracts, deals, Close won/lost. These tasks are Cole's, never Atlas's ("Each agent has one job"). */
export const SALES_TASK_RE = /\b(agreements?|contracts?|signed|deals?|dulcy sign|closed? won|marked won|won in close|closed? lost)\b/i;
export interface ReassignLine { id: number; from: string; to: string; title: string; why: string }
/** Atlas's open sales tasks (signed agreements linked to clients, deals, Close won/lost, contracts) → Cole. Onboarding stays Atlas's. Pure. */
export function reassignPlan(open: OpenTaskRow[]): ReassignLine[] {
  return open.filter((t) => t.agent === 'Atlas' && !['onboard', 'plan', 'plan-next', 'rest', 'bounce', 'ramp'].includes(kindOf(t.key)) && SALES_TASK_RE.test(t.title))
    .map((t) => ({ id: t.id, from: t.agent, to: 'Cole', title: t.title, why: 'sales work is Cole\'s (Alex 2026-11-30: Atlas = client success only)' }));
}
/** The one "inboxes resting" task's key (stages/accountHealth.ts REST_ALL_KEY). */
const REST_ALL = 'rest:all';
/**
 * The per-inbox "Rest <inbox> until its retest" tasks (165 on Atlas's list) close: ONE task per run now says
 * "N inboxes resting · next test <day>". A replacement waiting for Alex's ✅ (waiting_alex) stays. Pure.
 */
export function restRollupPlan(open: OpenTaskRow[]): CloseLine[] {
  return open.filter((t) => kindOf(t.key) === 'rest' && t.key !== REST_ALL && t.status !== 'waiting_alex')
    .map((t) => ({ id: t.id, agent: t.agent, title: t.title, why: 'folded into the one "inboxes resting" task' }));
}
/** Give the tasks to their new agent (the title and the work stay). Returns how many moved. */
export async function applyReassign(db: Db, lines: ReassignLine[]): Promise<number> {
  let n = 0;
  for (const l of lines) {
    const r = await db.query(`UPDATE hq_agent_tasks SET agent=$2, progress_note=$3, updated_at=now() WHERE id=$1 AND agent=$4 AND status <> 'done'`, [l.id, l.to, `Moved from ${l.from} to ${l.to}: ${l.why}`.slice(0, 300), l.from]);
    n += r.rowCount ?? 0;
  }
  return n;
}

export async function openTasks(db: Db): Promise<OpenTaskRow[]> {
  const r = await db.query(`SELECT id, agent, source_key, title, COALESCE(client,'') AS client, status, updated_at FROM hq_agent_tasks WHERE status <> 'done' ORDER BY id`);
  return r.rows.map((x) => ({ id: Number(x.id), agent: String(x.agent), key: String(x.source_key ?? ''), title: String(x.title ?? ''), client: String(x.client ?? ''), status: String(x.status), updated: new Date(x.updated_at).toISOString() }));
}

/** Close them (done, with the reason as the done note). Returns what was closed. */
export async function applyCleanup(db: Db, lines: CloseLine[]): Promise<number> {
  let n = 0;
  for (const l of lines) {
    const r = await db.query(`UPDATE hq_agent_tasks SET status='done', done_at=now(), done_note=$2, progress_note=$2, updated_at=now() WHERE id=$1 AND status <> 'done'`, [l.id, `Closed: ${l.why}`.slice(0, 300)]);
    n += r.rowCount ?? 0;
  }
  return n;
}

/** The CLI's report: open tasks per agent and kind, then what is (or would be) closed. Pure. */
export function cleanupReport(open: OpenTaskRow[], lines: CloseLine[], applied: boolean, moved: ReassignLine[] = []): string {
  const per = new Map<string, Map<string, number>>();
  for (const t of open) { const m = per.get(t.agent) ?? new Map(); m.set(kindOf(t.key) || '(no key)', (m.get(kindOf(t.key) || '(no key)') ?? 0) + 1); per.set(t.agent, m); }
  const head = [...per].sort((a, b) => [...b[1].values()].reduce((x, y) => x + y, 0) - [...a[1].values()].reduce((x, y) => x + y, 0))
    .map(([agent, m]) => `  ${agent}: ${[...m.values()].reduce((x, y) => x + y, 0)} open (${[...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})`);
  const each = lines.map((l) => `  #${l.id} ${l.agent}: ${l.title.slice(0, 70)} → ${l.why}`);
  const mv = moved.map((l) => `  #${l.id} ${l.from} → ${l.to}: ${l.title.slice(0, 70)}`);
  return [`Open tasks: ${open.length}`, ...head, '', `${applied ? 'Closed' : 'Would close'} ${lines.length}:`, ...each,
    ...(moved.length ? ['', `${applied ? 'Moved' : 'Would move'} ${moved.length} to Cole (sales work):`, ...mv] : []),
    ...(applied ? [] : ['', 'Nothing was changed. Run again with --apply to close them.'])].join('\n');
}
