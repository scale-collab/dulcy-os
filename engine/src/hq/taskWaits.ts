// "Waiting on you" means a real card (Alex 2026-11-30, HQ agent pages: Riley "Tasks · 8 open", several "Waiting on
// you" while Decisions said "No decisions waiting"; Cole "Tasks · 10 open", all "Not started" for 27 h).
//
// Root causes: (1) an agent marks a task waiting_alex through its update link with a one-line note, and nothing ever
// checked that a card exists, or moved the task when the card was decided or the deploy it waited on went live;
// (2) "Have Cole fix it" put tasks on Cole's list, but Cole has no routine and no engine handler, so nobody ever ran them.
//
// The sync below (every TASK_WAITS.everyMs, and right after a decision changes):
//   1. A task waiting on a Decision (decision_rec, or "Decision rec…" in a Fix-it task's note):
//        New / Waiting           → stays "Waiting on you" (a real card);
//        Approved, real action   → in progress, "Running the approved card" (the engine runs it);
//        Done, real action       → done (the card's action did the work);
//        Approved / Done, no action (a "go do it" card) → back to the agent, re-sent to its routine;
//        Failed                  → back to the agent, with the card's result;
//        Rejected                → done ("you said no").
//   2. A Fix-it task waiting_alex with no live card (agents set these through their update link):
//        an open HQ To-do for it (hq_asks dedupe_key task:<id>) → stays "Waiting on you";
//        the note says it needs a deploy → "Waiting on deploy" (re-sent once the engine runs a newer commit);
//        the note asks for Alex's choice (✅/❌)  → ONE Decision card is made (deduped), then "Waiting on you";
//        the note says it waits on someone else  → "Waiting on <them>";
//        anything else (e.g. "Riley will post the delete") → back to the agent ("Waiting on Riley"), re-sent.
//   3. "Waiting on deploy": when the engine runs a commit first seen after the wait began (engine_commits), the task
//      goes back to the agent through the fire path, so it checks the fix and finishes.
//   4. Cole's "Won in Close, not marked Won in Sales Data: X" tasks (wonSync.ts skipped deals): the Won sync's own
//      result (hq_won_sync) is checked; Won now = closed with a note; still missing = ONE Decision card listing all of
//      them (Riley's routine does it on ✅: Cole has none); results older than an hour = a Won sync run is queued first.
//   5. Every agent's open task gets worked (Alex 2026-11-30: "every agent's task"): an engine handler first (step 4,
//      or a task with an engine job); else its own routine (Riley, Sienna: fire.ts); else Riley's routine works it AS
//      that agent (its skill file, same approval rules: sends, money and big changes = one card for Alex). With no
//      Riley routine either it says "No worker for this agent yet" instead of "Not started".
//   6. Stalls: a task its worker has not moved for TASK_WAITS.stallMs is re-sent once ("post your step or finish");
//      still nothing after twice that = flagged "Stalled: re-sent, no update" on the task card (Ada's brief lists it).
// It only moves HQ task rows, makes Decision cards (New: asks, never actions) and starts agent routines (fire.ts, its
// own limits). Nothing is sent, launched or changed anywhere else. apply=false (the CLI's default) only reports.
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { upsertAgentTask, type TaskStatus, type WaitKind } from './agentTasks.js';
import { WON_TASK_PREFIX, ensureWonSync, WON_SYNC_STAGE } from './wonSync.js';
import { agentKey, fireAgent, type FireCfg } from '../agents/fire.js';

export const TASK_WAITS = {
  /** The scheduled sync: always on (Alex 2026-11-30: "it should always be on ... monitoring and getting things done"). */
  everyMs: 2 * 60_000,
  /** A task its worker has not moved for this long is re-sent once; still quiet after twice this long = flagged. */
  stallMs: 90 * 60_000,
  /** A Fix-it task "Not started" this long with no routine of its own goes to Riley (its own Fix it start goes first). */
  unsentAfterMs: 2 * 60_000,
  /** A Won sync result older than this is checked again (a run is queued) before a card is made. */
  wonFreshMs: 60 * 60_000,
  /** Decisions read per run (one Airtable read each). */
  maxDecisionReads: 40,
} as const;
/** The agent whose routine does the work of agents without one (Alex 2026-11-30: "goes to Riley's routine as a generic worker"). */
export const GENERIC_WORKER = 'Riley';
export const NO_WORKER = 'No worker for this agent yet';
/** The skill file the generic worker reads to work a task AS that agent (Alex 2026-11-30: "every agent's task"). */
export const AGENT_SKILL: Record<string, string> = {
  Ada: 'skills/ada-router/SKILL.md', Atlas: 'skills/atlas-campaign-operator/SKILL.md', Cole: 'skills/cole-sales-closing/SKILL.md',
  Echo: 'skills/echo-reply-handling/SKILL.md', Forge: 'skills/forge-offers/SKILL.md', Harper: 'skills/harper-hiring-people/SKILL.md',
  Ledger: 'skills/ledger-finance/SKILL.md', Lex: 'skills/lex-legal-hr/SKILL.md', Pixel: 'skills/pixel-paid-ads/SKILL.md',
  Riley: 'skills/riley-systems-repair/SKILL.md', Scout: 'skills/scout-lead-list-builder/SKILL.md', Scribe: 'skills/scribe-cold-email-copywriter/SKILL.md',
  Sienna: 'skills/sienna-social-content/SKILL.md',
};
/** What the generic worker is told when it works another agent's task. Pure. */
export const genericBrief = (agent: string) =>
  `This is ${agent}'s task and ${agent} has no routine: work it AS ${agent} (read ${AGENT_SKILL[agent] ?? "that agent's skill file in skills/"} first). ` +
  'Same approval rules: anything that sends, spends money or makes a big or client-facing change becomes ONE Decision card for Alex with Action "Run Change" and the exact steps (agents/run-change.md; never Action None for a change: it has nothing to run). ' +
  'If Alex already approved a card for this that had nothing to run, put its id in the Action Input as "follows" (it then runs on that approval); ' +
  'then set the task waiting_alex with "Decision rec..." in the note. Read-only checks and drafts need no card.';
const PENDING = ['New', 'Waiting'];

const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const text = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();

// ---------- pure parts ----------
/** "Waiting on Decision recXXXXXXXXXXXXXX" → that id. Pure. */
export const decisionIn = (s: string): string | null => /\bDecision\s+(rec[A-Za-z0-9]{14})\b/i.exec(String(s ?? ''))?.[1] ?? null;
/** The note says the task waits on a deploy ("Needs the engine deploy of fix rec…", "needs that deploy"). */
export const DEPLOY_RE = /\b(?:needs?|waits?|waiting|after|until|once)\b[^.;]{0,60}\bdeploy|\bdeploy(?:ment)?\b[^.;]{0,20}\b(?:needed|pending|waiting)\b/i;
/** The note asks Alex to choose ("Your choice ✅/❌", "your call"). */
export const CHOICE_RE = /\byour (?:choice|call|pick|decision)\b|✅\s*(?:\/|or)\s*❌|\byes or no\b/i;
/** The note says it waits on someone else ("waiting on the client", "waiting for EmailBison support"). */
const OTHER_RE = /\bwaiting (?:on|for) (the client|(?:[A-Z][A-Za-z0-9&.-]+)(?: (?:support|team))?)\b/;
const NOT_OTHER = new Set(['you', 'your', 'alex', 'decision', 'deploy', 'approval', 'ok', 'the']);
/** The agent says it does the next step itself ("Riley will post the delete", "I'll re-run it"). */
export const agentWill = (agent: string, note: string) => new RegExp(`\\b(?:${agent.replace(/[^A-Za-z]/g, '')}|I)(?:'ll| will)\\b`, 'i').test(note);
/** Fix-it tasks are the ones agents move themselves (update links); engine tasks keep their own flow. */
export const isFixIt = (key: string) => String(key ?? '').startsWith('fixit:');

export interface DecisionState { id: string; status: string; action: string; result: string; decidedBy: string }
export interface WaitTask {
  id: number; key: string; agent: string; title: string; status: TaskStatus; note: string; notes: string; link: string | null; client: string;
  decision: string | null; waitingOn: WaitKind | null; waitingLabel: string | null; waitSince: string | null; updated: string; created: string; jobKind: string | null;
}
export type WaitStep =
  | { do: 'keep'; why: string; linkDecision?: string }
  | { do: 'done'; note: string }
  | { do: 'running'; note: string; decision: string }
  | { do: 'to_agent'; note: string; event: string }
  | { do: 'deploy'; note: string }
  | { do: 'other'; label: string; note: string }
  | { do: 'card'; note: string };

const runsNothing = (d: DecisionState) => !d.action || d.action === 'None';
/** A task's linked Decision is decided: what happens to the task. null = still pending (or unknown): keep. Pure. */
export function decidedStep(t: Pick<WaitTask, 'agent'>, d: DecisionState): WaitStep | null {
  const by = d.decidedBy || 'You';
  const result = oneLine(d.result, 160);
  if (PENDING.includes(d.status)) return null;
  if (d.status === 'Rejected') return { do: 'done', note: `${by} said no on the card (Decision ${d.id}): stopped, nothing changed.` };
  if (d.status === 'Failed') return { do: 'to_agent', note: `The approved card failed (Decision ${d.id})${result ? `: ${result}` : ''}. Back to ${t.agent}.`, event: `decision-failed:${d.id}` };
  if (d.status === 'Approved' && !runsNothing(d)) return { do: 'running', note: `${by} approved (Decision ${d.id}): the engine is running it.`, decision: d.id };
  if (d.status === 'Done' && !runsNothing(d)) return { do: 'done', note: `Done by the approved card (Decision ${d.id})${result ? `: ${result}` : ''}.` };
  if (d.status === 'Approved' || d.status === 'Done') return { do: 'to_agent', note: `${by} approved the card (Decision ${d.id}): back to ${t.agent} to do it.`, event: `decision:${d.id}` };
  return null;
}

/**
 * Where a waiting task goes. decision: undefined = no Decision linked; null = linked but not found in Airtable;
 * askOpen = an open HQ To-do (hq_asks task:<id>) exists. Pure.
 */
export function waitStep(t: WaitTask, x: { decision?: DecisionState | null; askOpen?: boolean }): WaitStep {
  if (x.decision) {
    const s = decidedStep(t, x.decision);
    if (!s) return { do: 'keep', why: `card ${x.decision.id} is open`, linkDecision: x.decision.id };
    return s;
  }
  // Engine tasks (bounce, ramp, plans, onboarding) keep their own flow; only their Decision is settled above.
  if (!isFixIt(t.key)) return { do: 'keep', why: 'an engine task (its own stage moves it)' };
  if (x.askOpen) return { do: 'keep', why: 'an open HQ To-do' };
  const note = t.note;
  if (DEPLOY_RE.test(note)) return { do: 'deploy', note };
  if (CHOICE_RE.test(note)) return { do: 'card', note };
  const o = OTHER_RE.exec(note);
  if (o && !NOT_OTHER.has(o[1].toLowerCase()) && agentKey(o[1]) !== t.agent) return { do: 'other', label: `Waiting on ${o[1]}`.slice(0, 80), note };
  if (agentWill(t.agent, note)) return { do: 'to_agent', note: `${note} (Nothing waits on you: back to ${t.agent}.)`.slice(0, 300), event: `nocard:${Date.parse(t.updated)}` };
  return { do: 'to_agent', note: `No open card for you, so this is back with ${t.agent}${note ? `: ${note}` : '.'}`.slice(0, 300), event: `nocard:${Date.parse(t.updated)}` };
}

/** A deploy wait is over: the engine runs a commit first seen after the wait began. Pure. */
export const deployedSince = (waitSince: string | null, running: { sha: string; firstSeen: string } | null) =>
  !!running && !!waitSince && Date.parse(running.firstSeen) > Date.parse(waitSince);

export interface WonRow { status: string; rowLabel: string; note: string; updated: string }
export type WonStep = { do: 'close'; note: string } | { do: 'recheck' } | { do: 'card'; why: string } | { do: 'leave' };
/**
 * Cole's won-deal task: the Won sync's result decides. Won (marked/already) = close; a result older than the
 * task or than wonFreshMs = re-check first; otherwise it still needs a person = card. A task already waiting on a
 * card or on its worker is left to step 1. Pure.
 */
export function wonStep(t: Pick<WaitTask, 'created' | 'decision' | 'waitingOn'>, row: WonRow | null, now: number, syncOn: boolean): WonStep {
  if (row && ['marked', 'already'].includes(row.status)) return { do: 'close', note: `Sales Data has it as Won now${row.rowLabel ? ` ("${row.rowLabel}")` : ''}: closed by the engine.` };
  if (t.decision || t.waitingOn === 'agent') return { do: 'leave' };
  const stale = !row || Date.parse(row.updated) < Date.parse(t.created) || now - Date.parse(row.updated) > TASK_WAITS.wonFreshMs;
  if (stale && syncOn) return { do: 'recheck' };
  if (!row) return { do: 'card', why: 'Not in the Won sync any more (won over 180 days ago, or changed in Close).' };
  if (row.status === 'planned') return { do: 'card', why: `Sales Data row "${row.rowLabel}" found; the Won sync is in dry run (${WON_SYNC_STAGE} is not in LIVE_STAGES), so it was not marked.` };
  return { do: 'card', why: oneLine(row.note, 300) || 'No single Sales Data row matches it.' };
}

/** The HQ words for a waiting kind. Pure. */
export const waitLabel = (kind: WaitKind, worker: string, agent: string) =>
  kind === 'deploy' ? 'Waiting on deploy' : kind === 'no_worker' ? NO_WORKER : worker === agent ? `Waiting on ${agent}` : `Waiting on ${worker} (for ${agent})`;

// ---------- the sync ----------
export interface TaskWaitDeps {
  db: Db;
  cfg: FireCfg & Pick<Config, 'engineCommit'> & Partial<Pick<Config, 'dryRun' | 'liveStages' | 'closeApiKey' | 'airtableApiKey' | 'wonSyncEveryMin'>> & Partial<Config>;
  /** Airtable Decisions: read a card, make one. Without it, step 1 and the cards are skipped. */
  at?: Pick<AirtableClient, 'get' | 'create'> | null;
  apply: boolean;
  now?: Date;
}
export interface TaskWaitLine { taskId: number; agent: string; title: string; from: string; to: string; why: string }
export interface TaskWaitResult { apply: boolean; changed: number; cards: number; fired: number; lines: TaskWaitLine[] }

const STATUS_WORDS: Record<TaskStatus, string> = { open: 'Not started', in_progress: 'In progress', waiting_alex: 'Waiting on you', done: 'Done' };
const shown = (t: Pick<WaitTask, 'status' | 'waitingLabel'>) => (t.status !== 'done' && t.status !== 'waiting_alex' && t.waitingLabel) || STATUS_WORDS[t.status];

const toWait = (x: any): WaitTask => ({
  id: Number(x.id), key: String(x.source_key ?? ''), agent: String(x.agent), title: String(x.title), status: x.status, note: String(x.progress_note ?? ''), notes: String(x.notes ?? ''),
  link: x.link ?? null, client: String(x.client ?? ''), decision: x.decision_rec ?? null, waitingOn: x.waiting_on ?? null, waitingLabel: x.waiting_label ?? null,
  waitSince: x.wait_since ? new Date(x.wait_since).toISOString() : null, updated: new Date(x.updated_at).toISOString(), created: new Date(x.created_at).toISOString(), jobKind: x.job_kind ?? null,
});

let running: Promise<TaskWaitResult> | null = null;
/** One sync at a time in this process (the timer and a decision kick may meet): a second call waits for the first. */
export function syncTaskWaits(d: TaskWaitDeps): Promise<TaskWaitResult> {
  if (running && d.apply) return running.then(() => syncTaskWaits(d));
  const p = runSync(d);
  if (d.apply) { running = p; void p.finally(() => { if (running === p) running = null; }).catch(() => undefined); }
  return p;
}

async function runSync(d: TaskWaitDeps): Promise<TaskWaitResult> {
  const { db, cfg, apply } = d;
  const now = d.now ?? new Date();
  const res: TaskWaitResult = { apply, changed: 0, cards: 0, fired: 0, lines: [] };
  const hasRoutine = (agent: string) => !!cfg.agentFire?.[agentKey(agent)];
  // Every agent's task gets a worker (Alex 2026-11-30): its own routine, else Riley's routine working it as that agent.
  const workerFor = (t: Pick<WaitTask, 'agent'>): string | null => (hasRoutine(t.agent) ? t.agent : hasRoutine(GENERIC_WORKER) ? GENERIC_WORKER : null);
  const line = (t: WaitTask, to: string, why: string) => res.lines.push({ taskId: t.id, agent: t.agent, title: t.title, from: shown(t), to, why: oneLine(why, 300) });

  // The running commit (a deploy = a commit seen for the first time).
  let commit: { sha: string; firstSeen: string } | null = null;
  if (cfg.engineCommit) {
    if (apply) await db.query(`INSERT INTO engine_commits (commit_sha, first_seen_at) VALUES ($1, $2) ON CONFLICT (commit_sha) DO NOTHING`, [cfg.engineCommit, now]);
    const r = (await db.query(`SELECT first_seen_at FROM engine_commits WHERE commit_sha=$1`, [cfg.engineCommit])).rows[0];
    commit = { sha: cfg.engineCommit, firstSeen: r ? new Date(r.first_seen_at).toISOString() : now.toISOString() };
  }

  const save = async (t: WaitTask, u: { status: TaskStatus; note: string; decision?: string | null; wait?: { kind: WaitKind; label: string; since?: string | Date } | null }) => {
    if (!apply) return;
    const r = await upsertAgentTask(db, {
      agent: t.agent, key: t.key, title: t.title, status: u.status, note: u.note,
      ...(u.decision !== undefined ? { decision: u.decision } : {}), ...(u.wait !== undefined ? { waitingOn: u.wait } : {}),
      ...(u.status === 'done' ? { job: null, waitingUntil: null } : {}),
    });
    if (!('error' in r) && r.changed) res.changed++;
  };

  /** Back to the agent: re-sent to its routine (or Riley's, for a Fix-it task of an agent without one), or "No worker". */
  const toAgent = async (t: WaitTask, note: string, event: string, headline: string) => {
    const worker = workerFor(t);
    const label = worker ? waitLabel('agent', worker, t.agent) : NO_WORKER;
    line(t, label, note);
    await save(t, { status: 'open', note, decision: null, wait: { kind: worker ? 'agent' : 'no_worker', label, since: now } });
    if (!apply || !worker) return;
    const generic = worker !== t.agent;
    const reason = `${generic ? `For ${t.agent} (no routine of its own): ` : ''}${headline}: ${t.title} (HQ task #${t.id}${t.client ? `, ${t.client}` : ''})`;
    const details = [note, t.notes.trim().slice(0, 2000), t.link ? `HQ link: ${t.link}` : '',
      generic ? genericBrief(t.agent) : '',
      `Do this now and say in your report what you did and what is left (HQ task #${t.id}).`].filter(Boolean).join('\n');
    const r = await fireAgent(db, cfg, worker, reason, details, `${generic ? 'generic' : 'taskwait'}:${t.id}:${event}`);
    if (r.status !== 'off' && r.status !== 'idle') res.fired++;
  };

  // ---- 4. Cole's won-deal tasks ----
  await ensureWonSync(db);
  const wonTasks = (await db.query(`SELECT * FROM hq_agent_tasks WHERE status<>'done' AND agent='Cole' AND title LIKE $1 ORDER BY id`, [`${WON_TASK_PREFIX}%`])).rows.map(toWait);
  const syncOn = !!cfg.closeApiKey && !!cfg.airtableApiKey && (cfg.wonSyncEveryMin ?? 0) > 0;
  const needCard: { t: WaitTask; why: string }[] = [];
  let recheck = false;
  for (const t of wonTasks) {
    const lead = t.title.slice(WON_TASK_PREFIX.length).trim();
    const r = (await db.query(`SELECT status, row_label, note, updated_at FROM hq_won_sync WHERE lead_name=$1 ORDER BY (status IN ('marked','already')) DESC, updated_at DESC LIMIT 1`, [lead])).rows[0];
    const row: WonRow | null = r ? { status: String(r.status), rowLabel: String(r.row_label ?? ''), note: String(r.note ?? ''), updated: new Date(r.updated_at).toISOString() } : null;
    const s = wonStep(t, row, now.getTime(), syncOn);
    if (s.do === 'close') { line(t, 'Done', s.note); await save(t, { status: 'done', note: s.note, decision: null, wait: null }); }
    else if (s.do === 'recheck') {
      recheck = true;
      const note = 'Checking Sales Data again with the Close → Sales Data Won sync (run queued).';
      line(t, 'Waiting on the Won sync', note);
      await save(t, { status: 'in_progress', note, wait: { kind: 'other', label: 'Waiting on the Won sync', since: now } });
    } else if (s.do === 'card') needCard.push({ t, why: s.why });
  }
  if (recheck && apply) {
    const { trigger } = await import('../instant/trigger.js'); // loaded on use: stages import this file's neighbours
    await trigger(db, cfg as Config, { kind: WON_SYNC_STAGE, recordId: 'sales-won_sync', reason: "re-check Cole's won-deal tasks" }, now.getTime()).catch(() => undefined);
  }
  if (needCard.length) {
    const ids = needCard.map((x) => x.t.id).sort((a, b) => a - b);
    const cardKey = `won:${ids.join(',')}`;
    const note = `One card for you: ${needCard.length} won deal${needCard.length === 1 ? '' : 's'} to put in Sales Data (✅ = Riley does it).`;
    let rec: string | null = (await db.query(`SELECT decision_rec FROM hq_task_cards WHERE card_key=$1`, [cardKey])).rows[0]?.decision_rec ?? null;
    if (!rec && apply && d.at) {
      rec = await d.at.create(DECISIONS, wonCardFields(needCard.map((x) => ({ lead: x.t.title.slice(WON_TASK_PREFIX.length).trim(), why: x.why, taskId: x.t.id }))));
      await db.query(`INSERT INTO hq_task_cards (card_key, decision_rec, task_ids) VALUES ($1,$2,$3) ON CONFLICT (card_key) DO NOTHING`, [cardKey, rec, ids]);
      res.cards++;
    }
    for (const { t } of needCard) {
      line(t, 'Waiting on you', `${note}${rec ? ` Decision ${rec}.` : ' (card made on apply)'}`);
      if (rec) await save(t, { status: 'waiting_alex', note: `${note} Decision ${rec}.`, decision: rec, wait: null });
    }
    if (!rec && !apply) res.cards++;
  }

  // ---- 1-3. Waiting tasks ----
  const rows = (await db.query(
    `SELECT * FROM hq_agent_tasks WHERE status<>'done' AND (status='waiting_alex' OR waiting_on IN ('deploy','other'))
      ORDER BY id LIMIT 300`)).rows.map(toWait);
  const asks = new Set((await db.query(`SELECT dedupe_key FROM hq_asks WHERE done_at IS NULL AND dedupe_key = ANY($1)`, [rows.map((t) => `task:${t.id}`)])).rows.map((r) => String(r.dedupe_key)));
  const decisions = new Map<string, DecisionState | null>();
  let reads = 0;
  const readDecision = async (id: string): Promise<DecisionState | null | undefined> => {
    if (decisions.has(id)) return decisions.get(id);
    if (!d.at || reads >= TASK_WAITS.maxDecisionReads) return undefined;
    reads++;
    const r = await d.at.get(DECISIONS, id, [DF.status, DF.action, DF.result, DF.decidedBy]).catch(() => undefined);
    if (r === undefined) return undefined; // Airtable did not answer: unknown, nothing moves
    const v = r ? { id, status: text(r.fields[DF.status]), action: text(r.fields[DF.action]), result: text(r.fields[DF.result]), decidedBy: text(r.fields[DF.decidedBy]) } : null;
    decisions.set(id, v);
    return v;
  };
  const wonCardIds = new Set(needCard.map((x) => x.t.id));
  for (const t of rows) {
    if (wonCardIds.has(t.id)) continue;
    // Deploy waits: over when the engine runs a newer commit.
    if (t.status !== 'waiting_alex' && t.waitingOn === 'deploy') {
      if (deployedSince(t.waitSince, commit)) await toAgent(t, `Deployed (engine now on ${commit!.sha.slice(0, 7)}): check the fix and finish. Before: ${t.note}`.slice(0, 300), `deploy:${commit!.sha}`, 'Deployed: check your fix and finish');
      continue;
    }
    // Any task waiting on Alex follows the card its note names (Alex 2026-12-02: Riley's "Repair contact sample restart"
    // said "Waiting on you" 38 h after its card was Done; only Fix-it tasks read the "Decision rec…" in their note).
    const decId = t.decision ?? (isFixIt(t.key) || t.status === 'waiting_alex' ? decisionIn(t.note) : null);
    let dec: DecisionState | null | undefined;
    if (decId) {
      dec = await readDecision(decId);
      if (dec === undefined) continue; // could not read it now: try again next run
    }
    // An in-progress task we left running its approved card: only its end moves it.
    if (t.status !== 'waiting_alex') {
      if (!dec) { if (dec === null && t.waitingOn === 'other') await save(t, { status: t.status, note: t.note, decision: null, wait: null }); continue; }
      // The agent marked its card Done (or Alex rejected it): the task is finished (Alex 2026-11-30: Riley's
      // tasks stayed open after their cards were Done).
      if (runsNothing(dec) && (dec.status === 'Done' || dec.status === 'Rejected')) {
        await act(t, { do: 'done', note: dec.status === 'Done' ? `Done: the card is marked Done (Decision ${dec.id})${dec.result ? `: ${oneLine(dec.result, 160)}` : ''}.` : `${dec.decidedBy || 'You'} said no on the card (Decision ${dec.id}): stopped, nothing changed.` });
        continue;
      }
      // Approved and the agent is already on it (the approval started it): keep the link, do not start it again.
      if (runsNothing(dec) && dec.status !== 'Failed') continue;
      const s = decidedStep(t, dec);
      if (!s || s.do === 'running') continue;
      await act(t, s);
      continue;
    }
    const s = waitStep(t, { decision: dec ?? undefined, askOpen: asks.has(`task:${t.id}`) });
    await act(t, s);
  }

  async function act(t: WaitTask, s: WaitStep) {
    switch (s.do) {
      case 'keep':
        if (s.linkDecision && t.decision !== s.linkDecision) { line(t, 'Waiting on you', `linked to its open card ${s.linkDecision}`); await save(t, { status: 'waiting_alex', note: t.note, decision: s.linkDecision }); }
        return;
      case 'done': line(t, 'Done', s.note); await save(t, { status: 'done', note: s.note, decision: null, wait: null }); return;
      case 'running': line(t, 'Running the approved card', s.note); await save(t, { status: 'in_progress', note: s.note, decision: s.decision, wait: { kind: 'other', label: 'Running the approved card', since: now } }); return;
      case 'to_agent': await toAgent(t, s.note, s.event, s.event.startsWith('decision') ? 'Card decided' : 'Back to you (nothing waits on Alex)'); return;
      case 'deploy':
        // The wait began when the agent wrote the note: a deploy after that (even before this sync) ends it at once.
        if (deployedSince(t.updated, commit)) {
          await toAgent(t, `Deployed (engine now on ${commit!.sha.slice(0, 7)}): check the fix and finish. Before: ${s.note}`.slice(0, 300), `deploy:${commit!.sha}`, 'Deployed: check your fix and finish');
          return;
        }
        line(t, 'Waiting on deploy', s.note);
        await save(t, { status: 'in_progress', note: s.note, decision: null, wait: { kind: 'deploy', label: 'Waiting on deploy', since: t.updated } });
        return;
      case 'other': line(t, s.label, s.note); await save(t, { status: 'in_progress', note: s.note, decision: null, wait: { kind: 'other', label: s.label, since: t.updated } }); return;
      case 'card': {
        const key = `task:${t.id}:${createHash('sha256').update(s.note).digest('hex').slice(0, 12)}`;
        let rec: string | null = (await db.query(`SELECT decision_rec FROM hq_task_cards WHERE card_key=$1`, [key])).rows[0]?.decision_rec ?? null;
        if (!rec && apply && d.at) {
          rec = await d.at.create(DECISIONS, choiceCardFields(t));
          await db.query(`INSERT INTO hq_task_cards (card_key, decision_rec, task_ids) VALUES ($1,$2,$3) ON CONFLICT (card_key) DO NOTHING`, [key, rec, [t.id]]);
          res.cards++;
        } else if (!rec && !apply) res.cards++;
        line(t, 'Waiting on you', rec ? `card ${rec} for your ✅/❌` : 'a card for your ✅/❌ is made on apply');
        if (rec) await save(t, { status: 'waiting_alex', note: `${s.note} (Card for your ✅/❌: Decision ${rec}.)`.slice(0, 300), decision: rec, wait: null });
        return;
      }
    }
  }

  // ---- 5. Open tasks of agents without a routine: every agent's task gets worked (Alex 2026-11-30) ----
  // An engine handler goes first: a task with an engine job (Ada re-queues it) or in a planned wait is the engine's.
  const open = (await db.query(
    `SELECT * FROM hq_agent_tasks WHERE status='open' AND job_kind IS NULL AND (waiting_until IS NULL OR waiting_until <= $2)
        AND (waiting_on IS NULL OR waiting_on='no_worker') AND created_at < $1 ORDER BY id LIMIT 50`,
    [new Date(now.getTime() - TASK_WAITS.unsentAfterMs), now])).rows.map(toWait);
  for (const t of open) {
    if (hasRoutine(t.agent) || t.title.startsWith(WON_TASK_PREFIX)) continue; // its own routine (fire.ts sweep) / step 4's handler
    if (workerFor(t)) await toAgent(t, t.note || `Asked in HQ: ${t.title}`, 'generic', `Open task for ${t.agent}`);
    else if (t.waitingOn !== 'no_worker') { line(t, NO_WORKER, `${t.agent} has no routine and no Riley routine is set up`); await save(t, { status: 'open', note: t.note, wait: { kind: 'no_worker', label: NO_WORKER, since: now } }); }
  }

  // ---- 6. Stalls: a worked task nobody moved (engine-job tasks are Ada's: checkStaleTasks re-queues them) ----
  const quiet = (await db.query(
    `SELECT * FROM hq_agent_tasks WHERE status IN ('open','in_progress') AND job_kind IS NULL AND (waiting_until IS NULL OR waiting_until <= $2)
        AND (waiting_on IS NULL OR waiting_on='agent') AND COALESCE(waiting_label,'') NOT LIKE 'Stalled%' AND updated_at < $1 ORDER BY updated_at LIMIT 30`,
    [new Date(now.getTime() - TASK_WAITS.stallMs), now])).rows.map(toWait);
  for (const t of quiet) {
    const worker = workerFor(t);
    if (!worker) continue;
    // Only tasks someone was asked to work: an open one never sent is step 5's / fire.ts's.
    const sent = (await db.query(`SELECT dedupe_key, created_at FROM agent_fire_pending WHERE task_id=$1 ORDER BY id DESC LIMIT 20`, [t.id])).rows;
    if (!sent.length) continue;
    const mark = `:stall:${Date.parse(t.updated)}`;
    const nudged = sent.find((x) => String(x.dedupe_key ?? '').endsWith(mark));
    const quietFor = now.getTime() - Date.parse(t.updated);
    if (!nudged) {
      const generic = worker !== t.agent;
      const note = `No update for ${Math.round(quietFor / 60_000)} min: re-sent to ${worker}.`;
      line(t, shown(t), note);
      if (!apply) continue;
      const r = await fireAgent(db, cfg, worker, `${generic ? `For ${t.agent} (no routine of its own): ` : ''}Still on it? No update for ${Math.round(quietFor / 60_000)} min: ${t.title} (HQ task #${t.id})`,
        [`Post your current step (step, total, label, note) and eta_minutes on the task link, then finish it; or {status:'failed', note:'why'} if it cannot be done; or waiting_alex with a Decision card.`,
          t.note ? `Last note: ${t.note}` : '', generic ? genericBrief(t.agent) : '', t.notes.trim().slice(0, 1500)].filter(Boolean).join('\n'),
        `${generic ? 'generic' : 'taskwait'}:${t.id}${mark}`);
      if (r.status !== 'off' && r.status !== 'idle') res.fired++;
    } else if (now.getTime() - new Date(nudged.created_at).getTime() >= TASK_WAITS.stallMs) {
      const label = `Stalled: re-sent to ${worker}, no update`;
      line(t, label, `No update for ${Math.round(quietFor / 3_600_000)} h, also after the re-send.`);
      // The label only (the note and the last-update time stay the agent's).
      if (apply) await db.query(`UPDATE hq_agent_tasks SET waiting_on='agent', waiting_label=$2, wait_since=$3 WHERE id=$1 AND status<>'done'`, [t.id, label, now]);
      if (apply) res.changed++;
    }
  }
  return res;
}

// ---------- the cards ----------
/** A "your choice" card for one task: ✅ = the agent goes ahead, ❌ = the task stops. Action None. Pure. */
export function choiceCardFields(t: Pick<WaitTask, 'id' | 'agent' | 'title' | 'note' | 'notes' | 'client'>): Record<string, unknown> {
  return {
    [DF.title]: t.title.slice(0, 200), [DF.agent]: t.agent, [DF.status]: 'New', [DF.client]: t.client || 'Dulcy (systems)',
    [DF.issue]: oneLine(t.note, 1000), [DF.checked]: oneLine(`From ${t.agent}'s HQ task #${t.id}. ${t.notes}`, 1500),
    [DF.fix]: oneLine(t.note, 1000),
    [DF.details]: `HQ task #${t.id}. ✅ = go ahead: ${t.agent} does it. ❌ = stop: the task closes and nothing changes.`,
    [DF.action]: 'None', [DF.actionInput]: JSON.stringify({ hqTask: t.id }),
  };
}
/** ONE card for all of Cole's won deals still missing in Sales Data: ✅ = Riley's routine does it (Cole has none). Pure. */
export function wonCardFields(items: { lead: string; why: string; taskId: number }[]): Record<string, unknown> {
  const n = items.length;
  return {
    [DF.title]: `Sales Data: ${n} deal${n === 1 ? '' : 's'} won in Close, not marked Won`.slice(0, 200), [DF.agent]: GENERIC_WORKER, [DF.status]: 'New', [DF.client]: 'Dulcy (sales)',
    [DF.issue]: `Won in Close, but Sales Data has no Won row the Won sync can match, so the Sales Goals count misses ${n === 1 ? 'it' : 'them'}: ${items.map((x) => x.lead).join(', ')}.`.slice(0, 2000),
    [DF.checked]: items.map((x) => `${x.lead}: ${x.why}`).join('\n').slice(0, 5000),
    [DF.fix]: `On ✅ Riley (for Cole, who has no routine) gives each one a Sales Data row marked Won (Stage Won, Deal Closed?, Deal Closed Date from Close; Offer Amount only if empty), or fixes the row's contact email or company so the Won sync matches it, or says none should exist. Only these ${n}; nothing is sent.`,
    [DF.details]: `HQ tasks ${items.map((x) => `#${x.taskId}`).join(', ')} (Cole). Signed = Won in Close and Sales Data (Alex 2026-11-29). ❌ = leave them as they are: the tasks close.`,
    [DF.action]: 'None', [DF.actionInput]: JSON.stringify({ hqTasks: items.map((x) => x.taskId) }),
  };
}

/** The tasks linked to a Decision that are not done (the server skips a new Fix-it task when there is one). */
export async function tasksForDecision(db: Db, rec: string): Promise<number[]> {
  return (await db.query(`SELECT id FROM hq_agent_tasks WHERE decision_rec=$1 AND status<>'done'`, [rec])).rows.map((r) => Number(r.id));
}

/** The CLI's report: one line per task that changes (or would change). Pure. */
export function taskWaitReport(r: TaskWaitResult): string {
  const head = `${r.apply ? 'Changed' : 'Would change'} ${r.lines.length} task${r.lines.length === 1 ? '' : 's'}${r.cards ? `, ${r.apply ? 'made' : 'would make'} ${r.cards} card${r.cards === 1 ? '' : 's'}` : ''}${r.apply && r.fired ? `, ${r.fired} start${r.fired === 1 ? '' : 's'} sent` : ''}.`;
  const by = new Map<string, number>();
  for (const l of r.lines) by.set(`${l.from} → ${l.to}`, (by.get(`${l.from} → ${l.to}`) ?? 0) + 1);
  const sums = [...by].map(([k, n]) => `  ${n} × ${k}`);
  const each = r.lines.map((l) => `  #${l.taskId} ${l.agent}: ${l.title.slice(0, 70)}\n      ${l.from} → ${l.to}: ${l.why}`);
  return [head, ...sums, ...(each.length ? ['', ...each] : []), ...(r.apply ? [] : ['', 'Nothing was changed. Run again with --apply to do it.'])].join('\n');
}

/** Every TASK_WAITS.everyMs (with HQ and Airtable on). Never throws. */
export function startTaskWaits(db: Db, cfg: Config, signal: AbortSignal, at: Pick<AirtableClient, 'get' | 'create'> | null): void {
  if (!cfg.hqSessionSecret) return;
  const tick = () => { void syncTaskWaits({ db, cfg, at, apply: true }).then((r) => {
    if (r.lines.length) console.log(JSON.stringify({ level: 'info', message: 'task waits', changed: r.changed, cards: r.cards, fired: r.fired, lines: r.lines.slice(0, 20).map((l) => `#${l.taskId} ${l.from} → ${l.to}`) }));
  }).catch((e) => console.error(JSON.stringify({ level: 'error', message: 'task waits failed', err: String((e as Error).message ?? e).slice(0, 300) }))); };
  const first = setTimeout(tick, 20_000);
  const t = setInterval(tick, TASK_WAITS.everyMs);
  signal.addEventListener('abort', () => { clearTimeout(first); clearInterval(t); });
}

/** Right after a decision changed (HQ press, Slack ✅/❌, the decisions loop): one sync now. Never throws. */
export function taskWaitsSoon(db: Db, cfg: Config, at: Pick<AirtableClient, 'get' | 'create'> | null): void {
  void syncTaskWaits({ db, cfg, at, apply: true }).catch((e) => console.error(JSON.stringify({ level: 'error', message: 'task waits failed', err: String((e as Error).message ?? e).slice(0, 300) })));
}

/** For tests: forget a sync still marked as running. */
export function _resetTaskWaits(): void { running = null; }
