// HQ phone notifications: the watch loop (Alex 2026-11-27). Once a minute, and only while at least
// one device has notifications on, it looks for what is NEW since it last looked and hands each new
// thing to notify() (push.ts), then sends what waits (flushPush). Detectors reuse what HQ already reads:
//   every minute (Postgres, cheap): asks waiting on a person, agent tasks waiting on Alex, urgent
//     agent reports (campaign paused for bounces, launch refused), failed / needs-review engine runs
//     (once per kind per day), meetings Echo booked (calendar.book)
//   every minute (Postgres; Airtable only for the name of a list or campaign that has a push): each
//     Lead List / Campaign Center step that finished (owner, the "Step-by-step updates" switch;
//     several steps of one list within 60 s come as one push)
//   every 2 minutes (Airtable): new Decisions cards
//   every 10 minutes (Airtable): active campaigns over 4% bounce; meetings booked (Emails: WON / Meeting Booked At)
//   every 15 minutes (Airtable): inboxes in spam, warm-up off (the Deliverability model); clients signed or paid (Sales)
// A detector's first run only records what is there (nothing that already existed is pushed). Every
// detector is bounded (one read, capped rows) and a failing one is logged and skipped; it never
// stops the others or the engine. Nothing here writes Airtable, Slack or EmailBison.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createAirtableClient } from '../providers/airtable.js';
import { OWNER_ONLY, agentForJob, type Pile } from './agents.js';
import { pendingDecisions, type DecisionCard, type HqAirtable } from './decisions.js';
import { cleanActionUrl } from './asks.js';
import { firstSentence } from './needs.js';
import { nyDate, addDays } from './tasks.js';
import { CAMPAIGNS_T, KF, LEAD_LISTS_T, LF, LIST_ORDER, SECTIONS } from './campaigns.js';
import { STEP_NAMES, stepLabel } from '../activity.js';
import { EMAILS, EF, BK } from '../agents/emailsFields.js';
import { flushPush, kickFlush, notifySafe, pushKeys, pushText, webPushSender, PUSH_LIMITS, type PushEvent, type PushSender } from './push.js';
import { agentFlusher, flushAgentPushes, registerAgentFlusher } from './agentMessages.js';

/** Decisions a member (Josh) is pushed: the reply cards (the inbox is his job). Owners get every pile. */
export const MEMBER_PILES: readonly Pile[] = ['Replies'];
export const WATCH_EVERY = { fast: 60_000, steps: 60_000, decisions: 2 * 60_000, campaigns: 10 * 60_000, emails: 10 * 60_000, inboxes: 15 * 60_000, sales: 15 * 60_000, prune: 60 * 60_000 } as const;
/** At most this many new items per detector per run (the rest wait for the next run). */
export const WATCH_MAX = 50;

export interface InboxHealth { status: string; warmupOff: boolean; email: string }
export interface DealFacts { id: string; name: string; company: string; stages: { signed: boolean; paid: boolean }; signedDay: string; paidDay: string; paidVia?: string }
export interface WatchDeps {
  at?: HqAirtable;
  sender?: PushSender;
  /** Inbox health (default: the Deliverability model, deliverability.inboxIndex). */
  inboxes?: () => Promise<Map<string, InboxHealth> | undefined>;
  /** Dulcy's own deals (default: sales.allDeals). */
  deals?: () => Promise<DealFacts[]>;
  /** Quiet hours for agent chat pushes (default: the Urgent calls quiet hours). Tests pass a fake. */
  agentQuiet?: (now: Date) => Promise<boolean>;
}

// ---------- seen / due (Postgres) ----------
/** Run this detector now? Once per `everyMs` (kept in Postgres, so a restart does not run it twice). */
export async function watchDue(db: Db, name: string, everyMs: number, now = new Date()): Promise<boolean> {
  await db.query(`INSERT INTO hq_push_watch (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [name]);
  const r = await db.query(`UPDATE hq_push_watch SET last_run_at=$2 WHERE name=$1 AND (last_run_at IS NULL OR last_run_at <= $3) RETURNING name`, [name, now, new Date(now.getTime() - everyMs + 5_000)]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Which of these keys are new for this detector. The first run of a detector records them all and
 * returns none (what existed before notifications were on is never pushed). A key seen again stays
 * "seen" (its time moves), so something still there after 30 days is not pushed again.
 */
export async function firstSeen(db: Db, watch: string, ns: string, keys: string[], now = new Date()): Promise<string[]> {
  const uniq = [...new Set(keys.filter(Boolean))].slice(0, 2000);
  await db.query(`INSERT INTO hq_push_watch (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [watch]);
  const w = (await db.query(`SELECT baseline_at FROM hq_push_watch WHERE name=$1`, [watch])).rows[0];
  const r = uniq.length ? await db.query(
    `INSERT INTO hq_push_seen (key, seen_at) SELECT x, $2 FROM unnest($1::text[]) AS x ON CONFLICT (key) DO UPDATE SET seen_at=EXCLUDED.seen_at RETURNING key, (xmax = 0) AS inserted`,
    [uniq.map((k) => `${ns}:${k}`), now]) : { rows: [] as any[] };
  if (!w?.baseline_at) { await db.query(`UPDATE hq_push_watch SET baseline_at=$2 WHERE name=$1`, [watch, now]); return []; }
  const fresh = new Set(r.rows.filter((x: any) => x.inserted).map((x: any) => String(x.key).slice(ns.length + 1)));
  return uniq.filter((k) => fresh.has(k));
}

// ---------- events (pure) ----------
/** A new Decisions card → its push. Members get the Replies pile only; Money and Content are owner-only. */
export function decisionEvent(c: Pick<DecisionCard, 'id' | 'title' | 'agent' | 'client' | 'pile' | 'issue'>): PushEvent {
  const team = MEMBER_PILES.includes(c.pile) && !OWNER_ONLY.includes(c.agent);
  return {
    // A reply draft (the Replies pile) is a "reply" push (Alex 2026-11-30: Josh's default; the owner's is off).
    type: c.pile === 'Replies' ? 'reply' : 'decision', audience: team ? 'team' : 'owner', agent: c.agent || 'Ada', money: c.pile === 'Money' || c.pile === 'Content',
    title: `${c.agent || 'Ada'}: ${c.title || 'New decision'}`, body: [c.client, firstSentence(c.issue, 140)].filter(Boolean).join(' · '),
    url: `decisions/${c.id}`, dedupeKey: `decision:${c.id}`,
  };
}
/** An HQ route from a stored link (relative HQ routes only), else the fallback. Pure. */
export function hqRoute(link: unknown, fallback: string): string {
  const c = cleanActionUrl(String(link ?? ''));
  return c && !/^https:/i.test(c) ? c : fallback;
}
/**
 * The To-do list opened on these items (keys as the To-do has them: "ask:12", "task:3"): they come first,
 * highlighted, the first one opened ("needs?focus=ask%3A12"). At most 20 keys. Pure.
 */
export function needsFocus(keys: string[]): string {
  const ok = [...new Set(keys.filter((k) => /^(ask|task):\d{1,15}$/.test(k)))].slice(0, 20);
  return ok.length ? `needs?focus=${encodeURIComponent(ok.join(','))}` : 'needs';
}
/** One agent task, on its agent's page (scrolled to and highlighted): "agents/Riley/task/42". Pure. */
export const taskRoute = (agent: string, id: number | string) => `agents/${encodeURIComponent(agent)}/task/${encodeURIComponent(String(id))}`;
/** An agent's failed runs of one kind, on its agent's page (the runs opened, that kind highlighted). Pure. */
export const runsRoute = (agent: string, kind: string) => `agents/${encodeURIComponent(agent)}/runs/${encodeURIComponent(kind)}`;
/** Generic list pages an ask's link may name: a tap on such an ask opens the ask itself on the To-do. */
const LIST_ONLY = /^(?:needs|today)(?:[/?]|$)/;

export interface AskFacts { id: number; agent: string; title: string; why: string; action_url: string; audience: string; money: boolean; priority: string }
/**
 * An ask waiting on a person → its push. "everyone" asks reach members too (never Ledger's, Sienna's or money).
 * A tap opens the ask's own HQ page when it names one (decisions/rec…, campaigns/rec…), else the ask itself
 * on the To-do (2026-12-02: a tap must land on the item, not the app's start). Pure.
 */
export function askEvent(a: AskFacts): PushEvent {
  const team = a.audience === 'everyone' && !OWNER_ONLY.includes(a.agent) && !a.money;
  const own = hqRoute(a.action_url, '');
  return {
    type: 'agent', audience: team ? 'team' : 'owner', agent: a.agent, money: a.money || a.agent === 'Ledger',
    title: `${a.agent} needs you: ${a.title}`, body: a.why, url: own && !LIST_ONLY.test(own) ? own : needsFocus([`ask:${a.id}`]), dedupeKey: `ask:${a.id}`,
  };
}
export interface TaskFacts { id: number; agent: string; title: string; progress_note: string | null }
/** An agent task waiting on Alex → its push: a tap opens that task on its agent's page. Owner only. Pure. */
export function taskEvent(t: TaskFacts): PushEvent {
  return {
    type: 'agent', audience: 'owner', agent: t.agent, money: t.agent === 'Ledger', title: `${t.agent} is waiting on you: ${t.title}`,
    body: t.progress_note ?? '', url: taskRoute(t.agent, t.id), dedupeKey: `task:${t.id}`,
  };
}
export interface JobFailFacts { kind: string; n: number; review: boolean; error: string | null; key: string }
/** Failed or needs-review runs of one kind → the push: a tap opens those runs on the agent's page. Owner only. Pure. */
export function jobEvent(r: JobFailFacts): PushEvent {
  const agent = agentForJob(r.kind) ?? 'Riley';
  // A stopped reply send ("the prospect wrote again") is inbox work, not a broken system: it follows the
  // New replies switch (off for the owner, on for the inbox manager), not run failures (Alex 2026-12-08).
  const inbox = r.kind.startsWith('reply.');
  return {
    type: inbox ? 'reply' : 'error', audience: inbox ? 'team' : 'owner', agent, money: agent === 'Ledger',
    title: `${agent}: ${r.kind} ${r.review ? 'needs review' : 'failed'}${r.n > 1 ? ` (${r.n} runs)` : ''}`, body: firstSentence(r.error ?? '', 200) || 'A run did not finish.',
    url: runsRoute(agent, r.kind), dedupeKey: `job:${r.key}`,
  };
}

// ---------- step-by-step updates (Alex 2026-11-28, pure) ----------
// "Can we add a phone notification for when it goes step by step, like the 11 steps for creating a
// lead list and the Campaign Center steps." One push per step that finished (live runs only; a failed
// run keeps its own "failed" push). The numbers are the ones HQ shows: a lead list is "Step N of 11"
// by its Lead List Stage (campaigns.ts LIST_ORDER), so a step reports the stage it leaves the list in
// (Expand companies → Source Imported = 5/11, what the list page shows right after). A campaign is on
// the Campaign Center's stages: Strategy draft → Internal review → Client review → Approved: spintax
// and build → Launch ready → Live (6). Pause, Update senders and Top up are not stages: "Done: Pause".
/** The Lead List Stage each step leaves the list in (airtable/bridge.ts STAGE_AFTER, plus the steps that write the stage themselves or leave it as it is). */
export const LIST_STAGE_AFTER: Record<string, (typeof LIST_ORDER)[number]> = {
  'leadlist.restart': 'Source & ICP', 'leadlist.restartcontacts': 'Source Imported', 'leadlist.filters': 'Targeting', 'leadlist.sample': 'Searching',
  'leadlist.expand': 'Source Imported', 'leadlist.refit': 'Source Imported', 'leadlist.deepreview': 'Source Imported',
  'leadlist.contacts': 'Contacts Ready', 'leadlist.deepcontacts': 'Contacts Ready',
  'leadlist.verify': 'Verification', 'leadlist.enrichprompt': 'Verification',
  'leadlist.enrich': 'QA', 'leadlist.skipenrich': 'QA', 'leadlist.qa': 'Ready',
};
/** The Campaign Center stages in build order (campaigns.ts SECTIONS lists them live first). */
export const CC_STEPS: string[] = (['draft', 'internal', 'review', 'build', 'launch', 'live'] as const).map((k) => SECTIONS.find((x) => x.key === k)!.label);
/** Campaign steps: the Campaign Center stage (1-based) each leaves the campaign in (null = not a stage). */
export const CAMPAIGN_STEP: Record<string, { stage: number | null; label: string }> = {
  'scribe.copy': { stage: 2, label: 'Copy written' }, 'campaign.build': { stage: 5, label: STEP_NAMES['campaign.build'] },
  'campaign.launch': { stage: 6, label: STEP_NAMES['campaign.launch'] }, 'campaign.pause': { stage: null, label: STEP_NAMES['campaign.pause'] },
  'campaign.senders': { stage: null, label: STEP_NAMES['campaign.senders'] }, 'campaign.topup': { stage: null, label: STEP_NAMES['campaign.topup'] },
};
export const STEP_KINDS = [...Object.keys(LIST_STAGE_AFTER), ...Object.keys(CAMPAIGN_STEP)];
/** Steps of one list within this long come as one push; a list that keeps finishing steps is pushed after 5 minutes anyway. */
export const STEP_COALESCE_MS = 60_000;
export const STEP_MAX_WAIT_MS = 5 * 60_000;

export interface StepNext { text: string; /** Waits on Alex: "ready for your approval". */ alex?: boolean }
export interface StepDone {
  jobId: number; kind: string; page: 'list' | 'campaign'; rec: string; at: number;
  /** The HQ step number after this step (null = not a stage) and how many there are. */ step: number | null; of: number; label: string; next: StepNext | null;
}
export interface StepFacts { id: number; kind: string; rec: string; at: number; listStage?: string | null; sample?: boolean; qaPassed?: boolean | null; /** Expand's rung (usable companies): "Expand companies to 4,000". */ target?: number | null }

/** One finished job → the step it is, with HQ's number and what comes next. Null = not a step. Pure. */
export function stepOf(j: StepFacts): StepDone | null {
  if (!/^rec[A-Za-z0-9]{14}$/.test(j.rec)) return null;
  const base = { jobId: j.id, kind: j.kind, rec: j.rec, at: j.at };
  if (LIST_STAGE_AFTER[j.kind]) {
    const written = (LIST_ORDER as readonly string[]).includes(String(j.listStage ?? '')) ? String(j.listStage) : null;
    const stage = written ?? LIST_STAGE_AFTER[j.kind];
    const qaFailed = j.kind === 'leadlist.qa' && (j.qaPassed === false || stage === 'QA');
    const label = stepLabel(j.kind, { target: j.target });
    const next = ((): StepNext | null => {
      switch (j.kind) {
        case 'leadlist.restart': case 'leadlist.filters': return { text: 'Company sample' };
        case 'leadlist.sample': return { text: 'Approve the company sample', alex: true };
        case 'leadlist.expand': case 'leadlist.refit': case 'leadlist.deepreview': case 'leadlist.restartcontacts': return { text: 'Find contacts' };
        case 'leadlist.contacts': return j.sample ? { text: 'Approve the contact sample', alex: true } : { text: 'Verify' };
        case 'leadlist.deepcontacts': return { text: 'Verify' };
        case 'leadlist.verify': return { text: 'Enrichment (or skip it)' };
        case 'leadlist.enrichprompt': return { text: 'Review the enrichment prompt, then Run enrichment', alex: true };
        case 'leadlist.enrich': case 'leadlist.skipenrich': return { text: 'Automated QA' };
        case 'leadlist.qa': return qaFailed ? { text: 'Fix the flagged leads, then run QA again' } : { text: 'Build campaign (Campaign Center)' };
        default: return null;
      }
    })();
    return { ...base, page: 'list', step: LIST_ORDER.indexOf(stage as (typeof LIST_ORDER)[number]) + 1, of: LIST_ORDER.length, label: qaFailed ? `${label} (failed)` : label, next };
  }
  const c = CAMPAIGN_STEP[j.kind];
  if (!c) return null;
  const next: StepNext | null = j.kind === 'scribe.copy' ? { text: 'Approve copy + list', alex: true } : j.kind === 'campaign.build' ? { text: 'Launch' } : null;
  return { ...base, page: 'campaign', step: c.stage, of: CC_STEPS.length, label: c.label, next };
}

/** "Step 5/11 done: Expand companies · next: Find contacts" (several: "Steps 3–4/11 done: Generate filters, Company sample · next: …"). Pure. */
export function stepBody(steps: StepDone[]): string {
  const list = [...steps].sort((a, b) => a.at - b.at || a.jobId - b.jobId);
  if (!list.length) return '';
  const nums = [...new Set(list.map((x) => x.step).filter((x): x is number => typeof x === 'number' && x > 0))].sort((a, b) => a - b);
  const of = list[0].of;
  const head = !nums.length ? 'Done' : nums.length === 1 ? `Step ${nums[0]}/${of} done` : `Steps ${nums[0]} to ${nums[nums.length - 1]}/${of} done`;
  const labels = [...new Set(list.map((x) => x.label))].join(', ');
  const last = list[list.length - 1];
  const tail = last.next ? ` · next: ${last.next.text}${last.next.alex ? ', ready for your approval' : ''}`
    : last.kind === 'campaign.launch' ? ' · it is live' : '';
  return `${head}: ${labels}${tail}`;
}
/** The push for the steps of one list or campaign: title = its name, a tap opens its page in HQ. Owner only. Pure. */
export function stepEvent(name: string, steps: StepDone[]): PushEvent {
  const first = steps[0];
  const ids = [...new Set(steps.map((x) => x.jobId))].sort((a, b) => a - b);
  return {
    type: 'step', audience: 'owner', agent: first.page === 'list' ? 'Scout' : 'Atlas',
    title: pushText(name, 60) || (first.page === 'list' ? 'Lead list' : 'Campaign'), body: stepBody(steps),
    url: first.page === 'list' ? `campaigns/list/${first.rec}` : `campaigns/${first.rec}`,
    dedupeKey: `steps:${first.rec}:${ids.join(',')}`.slice(0, 200),
  };
}
/** "Acme - Generic Emails" (a built part) → "Acme". */
const PART_SUFFIX = /\s+-\s+(?:Generic|Direct) Emails\s*$/i;

// ---------- detectors ----------
type Detector = (db: Db, now: Date) => Promise<number>;

async function decisionsWatch(db: Db, at: HqAirtable, now: Date): Promise<number> {
  const cards = await pendingDecisions(at);
  const fresh = new Set((await firstSeen(db, 'decisions', 'decision', cards.map((c) => c.id), now)).slice(0, WATCH_MAX));
  let n = 0;
  for (const c of cards) if (fresh.has(c.id)) n += await notifySafe(db, decisionEvent(c), now);
  return n;
}

const asksWatch: Detector = async (db, now) => {
  const today = nyDate(now);
  const rows = (await db.query(
    `SELECT id, agent, title, why, action_url, audience, money, priority FROM hq_asks
     WHERE done_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= $1) AND (due_date IS NULL OR due_date <= $2::date) AND created_at > $3
     ORDER BY id DESC LIMIT 200`, [now, today, new Date(now.getTime() - 14 * 86_400_000)])).rows as AskFacts[];
  const fresh = new Set((await firstSeen(db, 'asks', 'ask', rows.map((r) => String(r.id)), now)).slice(0, WATCH_MAX));
  let n = 0;
  for (const a of rows) if (fresh.has(String(a.id))) n += await notifySafe(db, askEvent({ ...a, id: Number(a.id), money: a.money === true }), now);
  return n;
};

/** Agent tasks waiting on Alex that no Decision covers (the Decision has its own push). Owner only. */
const tasksWatch: Detector = async (db, now) => {
  const rows = (await db.query(
    `SELECT id, agent, title, progress_note FROM hq_agent_tasks
     WHERE status='waiting_alex' AND decision_rec IS NULL AND COALESCE(link,'') NOT LIKE 'decisions%' ORDER BY id DESC LIMIT 200`)).rows;
  const fresh = new Set((await firstSeen(db, 'tasks', 'task', rows.map((r) => String(r.id)), now)).slice(0, WATCH_MAX));
  let n = 0;
  for (const t of rows) if (fresh.has(String(t.id))) n += await notifySafe(db, taskEvent({ ...t, id: Number(t.id) }), now);
  return n;
};

/** Urgent agent reports (live only): a campaign paused for bounces, a refused launch, Ledger's urgent money. Owner only. */
const reportsWatch: Detector = async (db, now) => {
  const rows = (await db.query(`SELECT id, agent, title, summary FROM hq_reports WHERE urgent AND NOT dry_run AND created_at > $1 ORDER BY id DESC LIMIT 50`, [new Date(now.getTime() - 86_400_000)])).rows;
  const fresh = new Set(await firstSeen(db, 'reports', 'report', rows.map((r) => String(r.id)), now));
  let n = 0;
  for (const r of rows) {
    if (!fresh.has(String(r.id))) continue;
    n += await notifySafe(db, { type: 'urgent', audience: 'owner', agent: r.agent, money: r.agent === 'Ledger', title: `${r.agent}: ${r.title}`, body: r.summary, url: `report/${r.id}`, dedupeKey: `report:${r.id}` }, now);
  }
  return n;
};

/** Engine runs that failed or need review (last 2 h): one push per kind per day (the day of the latest failure). Owner only. */
const jobsWatch: Detector = async (db, now) => {
  const rows = (await db.query(
    `SELECT kind, count(*)::int AS n, max(updated_at) AS at, (array_agg(left(COALESCE(error, ''), 300) ORDER BY id DESC))[1] AS error, bool_or(status='needs_review') AS review
     FROM jobs WHERE status IN ('failed','needs_review') AND NOT dry_run AND updated_at > $1 GROUP BY kind ORDER BY kind LIMIT 50`, [new Date(now.getTime() - 2 * 3_600_000)])).rows
    .map((r) => ({ ...r, key: `${r.kind}:${nyDate(new Date(r.at))}` }));
  const fresh = new Set(await firstSeen(db, 'jobs', 'job', rows.map((r) => r.key), now));
  let n = 0;
  for (const r of rows) if (fresh.has(r.key)) n += await notifySafe(db, jobEvent({ kind: String(r.kind), n: Number(r.n), review: r.review === true, error: r.error, key: r.key }), now);
  return n;
};

/** Meetings Echo booked on a client's calendar (calendar.book succeeded, live). Members too (no money in it). */
const bookedJobsWatch: Detector = async (db, now) => {
  const rows = (await db.query(
    `SELECT id, record_id, result FROM jobs WHERE kind='calendar.book' AND status='succeeded' AND NOT dry_run AND updated_at > $1 ORDER BY id DESC LIMIT 50`, [new Date(now.getTime() - 86_400_000)])).rows
    .filter((r) => r.result?.booked === true && /^rec[A-Za-z0-9]{14}$/.test(String(r.record_id)));
  const fresh = new Set(await firstSeen(db, 'booked-jobs', 'booked', rows.map((r) => String(r.record_id)), now));
  let n = 0;
  for (const r of rows) {
    if (!fresh.has(String(r.record_id))) continue;
    n += await notifySafe(db, { type: 'good', audience: 'team', agent: 'Echo', title: 'Meeting booked', body: pushText(r.result?.message, 200), url: `thread/${r.record_id}`, dedupeKey: `booked:${r.record_id}` }, now);
  }
  return n;
};

/**
 * Lead List / Campaign Center steps that finished (live runs, last 2 h). First run: records only.
 * A list's new steps wait until it has been quiet for 60 s (or 5 minutes passed), then go as ONE push.
 * Names: the job's own input when it has one, else one Airtable read per list or campaign that has a
 * push (at most 10 a run; without Airtable: "Lead list" / "Campaign").
 */
async function stepsWatch(db: Db, at: Pick<HqAirtable, 'get'> | undefined, now: Date): Promise<number> {
  const rows = (await db.query(
    `SELECT j.id, j.kind, j.record_id, j.updated_at, j.input->>'name' AS input_name, (j.input->'companies') IS NOT NULL AS sample, j.input->>'target' AS target,
            j.result->'airtableFields'->>'${LF.stage}' AS list_stage, j.result->'qa'->>'passed' AS qa_passed,
            a.parent_record, a.campaign_record, p.campaign_rec AS plan_campaign
     FROM jobs j
       LEFT JOIN airtable_jobs a ON a.job_id = j.id
       LEFT JOIN campaign_plans p ON j.kind = 'scribe.copy' AND p.id::text = substring(j.record_id from '^scribe-copy-([0-9]{1,9})$')
     WHERE j.status = 'succeeded' AND NOT j.dry_run AND j.kind = ANY($1) AND j.updated_at > $2
     ORDER BY j.id DESC LIMIT 200`, [STEP_KINDS, new Date(now.getTime() - 2 * 3_600_000)])).rows;
  const names = new Map<string, string>();
  const steps: StepDone[] = [];
  for (const r of rows) {
    const kind = String(r.kind);
    const rec = kind.startsWith('leadlist.') ? String(r.record_id)
      : kind === 'scribe.copy' ? String(r.plan_campaign ?? '')
        : kind === 'campaign.topup' ? String(r.campaign_record ?? '')
          : String(r.parent_record || r.campaign_record || r.record_id);
    const st = stepOf({ id: Number(r.id), kind, rec, at: new Date(r.updated_at).getTime(), listStage: r.list_stage, sample: r.sample === true, target: Number(r.target) || null, qaPassed: r.qa_passed === 'true' ? true : r.qa_passed === 'false' ? false : null });
    if (!st) continue;
    steps.push(st);
    const nm = pushText(String(r.input_name ?? '').replace(PART_SUFFIX, ''), 80);
    if (nm && !names.has(`${st.page}:${rec}`)) names.set(`${st.page}:${rec}`, nm);
  }
  const keys = steps.map((x) => String(x.jobId));
  const w = (await db.query(`SELECT baseline_at FROM hq_push_watch WHERE name='steps'`)).rows[0];
  if (!w?.baseline_at) { await firstSeen(db, 'steps', 'step', keys, now); return 0; }
  const seen = new Set((await db.query(`SELECT key FROM hq_push_seen WHERE key = ANY($1)`, [keys.map((k) => `step:${k}`)])).rows.map((x: any) => String(x.key).slice(5)));
  const groups = new Map<string, StepDone[]>();
  for (const x of steps) if (!seen.has(String(x.jobId))) groups.set(`${x.page}:${x.rec}`, [...(groups.get(`${x.page}:${x.rec}`) ?? []), x]);
  const t = now.getTime();
  const ready = [...groups.entries()].filter(([, g]) => Math.max(...g.map((x) => x.at)) <= t - STEP_COALESCE_MS || Math.min(...g.map((x) => x.at)) <= t - STEP_MAX_WAIT_MS).slice(0, WATCH_MAX);
  let reads = 0, n = 0;
  for (const [key, g] of ready) {
    const fresh = new Set(await firstSeen(db, 'steps', 'step', g.map((x) => String(x.jobId)), now));
    const mine = g.filter((x) => fresh.has(String(x.jobId)));
    if (!mine.length) continue;
    let name = names.get(key) ?? '';
    if (!name && at && reads < 10) {
      reads++;
      const isList = mine[0].page === 'list';
      const rec = await at.get(isList ? LEAD_LISTS_T : CAMPAIGNS_T, mine[0].rec, isList ? [LF.name, LF.fileName] : [KF.name]).catch(() => null);
      name = pushText(String((isList ? rec?.fields[LF.name] || rec?.fields[LF.fileName] : rec?.fields[KF.name]) ?? '').replace(PART_SUFFIX, ''), 80);
    }
    n += await notifySafe(db, stepEvent(name, mine), now);
  }
  return n;
}

/** Active campaigns over 4% bounce (the rule: over 4% = paused and investigated). Owner only. */
async function campaignsWatch(db: Db, at: HqAirtable, now: Date): Promise<number> {
  const rows = (await at.list(CAMPAIGNS_T, `{Campaign Status}='Active'`, [KF.name, KF.status, KF.bouncedPct, KF.sent], 1000))
    .map((r) => ({ id: r.id, name: pushText(r.fields[KF.name], 80) || 'Campaign', status: pushText(r.fields[KF.status], 40), bounce: Number(r.fields[KF.bouncedPct]) || 0 }))
    .filter((c) => c.status === 'Active' && c.bounce > 4);
  const fresh = new Set((await firstSeen(db, 'campaigns', 'bounce', rows.map((c) => c.id), now)).slice(0, WATCH_MAX));
  const list = rows.filter((c) => fresh.has(c.id));
  if (!list.length) return 0;
  const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;
  const one = list.length === 1 ? list[0] : null;
  return notifySafe(db, {
    type: 'urgent', audience: 'owner', agent: 'Atlas',
    title: one ? `Bounce ${pct(one.bounce)}: ${one.name}` : `${list.length} campaigns over 4% bounce`,
    body: one ? 'Over 4% = pause and investigate. Atlas and the bounce check are on it.' : list.slice(0, 3).map((c) => `${c.name} ${pct(c.bounce)}`).join(' · '),
    url: one ? `campaigns/${one.id}` : 'campaigns', dedupeKey: `bounce:${list.map((c) => c.id).sort().join(',')}`.slice(0, 200),
  }, now);
}

/** Meetings booked by any route (GHL, a person, Echo): Emails rows marked WON or with Meeting Booked At (last 2 days). */
async function bookedEmailsWatch(db: Db, at: HqAirtable, now: Date): Promise<number> {
  const since = now.getTime() - 2 * 86_400_000;
  const rows = (await at.list(EMAILS, `OR(IS_AFTER({Meeting Booked At},DATEADD(NOW(),-2,'days')),AND({Opportunity Status}='WON',IS_AFTER(LAST_MODIFIED_TIME({Opportunity Status}),DATEADD(NOW(),-2,'days'))))`,
    [BK.meetingBookedAt, BK.opportunity, EF.leadName, EF.company], 200))
    .filter((r) => { const t = Date.parse(pushText(r.fields[BK.meetingBookedAt], 40)); return (Number.isFinite(t) && t >= since) || pushText(r.fields[BK.opportunity], 20) === 'WON'; });
  const fresh = new Set((await firstSeen(db, 'booked-emails', 'booked', rows.map((r) => r.id), now)).slice(0, WATCH_MAX));
  let n = 0;
  for (const r of rows) {
    if (!fresh.has(r.id)) continue;
    const who = pushText(r.fields[EF.leadName], 60), co = pushText(r.fields[EF.company], 60);
    n += await notifySafe(db, { type: 'good', audience: 'team', agent: 'Echo', title: `Meeting booked${who ? `: ${who}` : ''}`, body: co, url: `thread/${r.id}`, dedupeKey: `booked:${r.id}` }, now);
  }
  return n;
}

/** Inboxes that went to spam, and inboxes with warm-up off: one push each kind per run. Owner only. */
async function inboxesWatch(db: Db, read: () => Promise<Map<string, InboxHealth> | undefined>, now: Date): Promise<number> {
  const idx = await read();
  if (!idx) return 0;
  const all = [...idx.entries()];
  const spam = all.filter(([, x]) => x.status === 'spam');
  const off = all.filter(([, x]) => x.warmupOff);
  let n = 0;
  for (const [kind, list, word] of [['spam', spam, 'in spam'], ['warmup', off, 'with warm-up off']] as const) {
    const fresh = new Set((await firstSeen(db, `inboxes-${kind}`, kind, list.map(([id]) => id), now)).slice(0, WATCH_MAX));
    const got = list.filter(([id]) => fresh.has(id));
    if (!got.length) continue;
    const emails = got.map(([, x]) => x.email).filter(Boolean);
    n += await notifySafe(db, {
      type: 'urgent', audience: 'owner', agent: 'Atlas', title: got.length === 1 ? `Inbox ${word}: ${emails[0] || 'one inbox'}` : `${got.length} inboxes ${word}`,
      body: got.length === 1 ? (kind === 'spam' ? 'It lands in spam: Atlas rests or replaces it.' : 'Turn warm-up back on.') : `${emails.slice(0, 3).join(' · ')}${got.length > 3 ? ` +${got.length - 3} more` : ''}`,
      url: 'deliverability', dedupeKey: `${kind}:${got.map(([id]) => id).sort().join(',')}`.slice(0, 200),
    }, now);
  }
  return n;
}

/** Clients that signed or paid (the Sales view's own facts; last 3 days). Owner only (money). */
async function salesWatch(db: Db, read: () => Promise<DealFacts[]>, now: Date): Promise<number> {
  const since = addDays(nyDate(now), -3);
  const deals = await read();
  let n = 0;
  for (const [kind, pick] of [['signed', (d: DealFacts) => d.stages.signed && !!d.signedDay && d.signedDay >= since], ['paid', (d: DealFacts) => d.stages.paid && !!d.paidDay && d.paidDay >= since]] as const) {
    const list = deals.filter(pick);
    const fresh = new Set((await firstSeen(db, `sales-${kind}`, kind, list.map((d) => d.id), now)).slice(0, WATCH_MAX));
    for (const d of list) {
      if (!fresh.has(d.id)) continue;
      const who = d.company || d.name || 'A client';
      n += await notifySafe(db, {
        type: 'good', audience: 'owner', money: true, agent: 'Cole', title: kind === 'signed' ? `Client signed: ${who}` : `Client paid: ${who}`,
        body: kind === 'signed' ? `${d.name && d.company ? `${d.name} signed` : 'Signed'} ${d.signedDay}.` : `First payment seen ${d.paidDay}${d.paidVia ? ` (${d.paidVia})` : ''}.`,
        url: `sales/${d.id}`, dedupeKey: `${kind}:${d.id}`,
      }, now);
    }
  }
  return n;
}

// ---------- the tick ----------
export interface TickResult { ran: string[]; queued: number; pushes: number; skipped?: string }

/** One minute of the watch loop. Does nothing (reads nothing) while no device has notifications on. */
export async function pushTick(db: Db, cfg: Config, deps: WatchDeps = {}, now = new Date()): Promise<TickResult> {
  const out: TickResult = { ran: [], queued: 0, pushes: 0 };
  // A phone with push, or a computer with HQ open and desktop alerts on (2026-11-30).
  const devices = Number((await db.query(`SELECT (SELECT count(*) FROM hq_push_subscriptions) + (SELECT count(*) FROM hq_push_settings WHERE desktop_seen_at > $1) AS n`, [new Date(now.getTime() - 10 * 60_000)])).rows[0].n);
  if (!devices) { out.skipped = 'no device has notifications on'; return out; }
  const run = async (name: string, everyMs: number, fn: () => Promise<number>) => {
    if (!(await watchDue(db, name, everyMs, now))) return;
    try { out.queued += await fn(); out.ran.push(name); } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'push watch failed', watch: name, err: String((e as Error).message ?? e).slice(0, 200) }));
    }
  };
  await run('fast', WATCH_EVERY.fast, async () => (await asksWatch(db, now)) + (await tasksWatch(db, now)) + (await reportsWatch(db, now)) + (await jobsWatch(db, now)) + (await bookedJobsWatch(db, now)));
  const at = deps.at;
  await run('steps', WATCH_EVERY.steps, () => stepsWatch(db, at, now));
  if (at) {
    await run('decisions', WATCH_EVERY.decisions, () => decisionsWatch(db, at, now));
    await run('campaigns', WATCH_EVERY.campaigns, () => campaignsWatch(db, at, now));
    await run('emails', WATCH_EVERY.emails, () => bookedEmailsWatch(db, at, now));
    const inboxes = deps.inboxes ?? (async () => (await import('./deliverability.js')).inboxIndex(at, db, cfg));
    await run('inboxes', WATCH_EVERY.inboxes, () => inboxesWatch(db, inboxes, now));
    const deals = deps.deals ?? (async () => (await (await import('./sales.js')).allDeals(at, db, false, now.getTime())).deals);
    await run('sales', WATCH_EVERY.sales, () => salesWatch(db, deals, now));
  }
  await run('prune', WATCH_EVERY.prune, async () => {
    const old = new Date(now.getTime() - PUSH_LIMITS.keepDays * 86_400_000);
    await db.query(`DELETE FROM hq_push_seen WHERE seen_at < $1`, [old]);
    await db.query(`DELETE FROM hq_push_log WHERE created_at < $1`, [old]);
    await db.query(`DELETE FROM hq_push_presence WHERE seen_at < $1`, [new Date(now.getTime() - 86_400_000)]);
    return 0;
  });
  // Agents' own chat messages (agentMessages.ts): one push per agent per 10 minutes, none while in HQ or in quiet hours.
  try { out.queued += (await flushAgentPushes(db, now, deps.agentQuiet ? { quiet: deps.agentQuiet } : {})).pushed; } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'agent message pushes failed', err: String((e as Error).message ?? e).slice(0, 200) }));
  }
  out.pushes = (await flushPush(db, cfg, deps.sender ?? webPushSender(), now)).pushes;
  return out;
}

/** Start the loop (every minute). Off without HQ (HQ_SESSION_SECRET) or with HQ_PUSH=off. Makes the VAPID key pair on start. */
export function startPushLoop(db: Db, cfg: Config, signal: AbortSignal, deps: WatchDeps = {}): void {
  if (!cfg.hqSessionSecret || !cfg.hqPushOn) return;
  const at = deps.at ?? (cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : undefined);
  const sender = deps.sender ?? webPushSender();
  void pushKeys(db, cfg).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'push keys not ready', err: String((e as Error).message ?? e).slice(0, 200) })));
  // An agent's chat message is pushed at once (within its rules), not on the next minute.
  registerAgentFlusher(agentFlusher(db, () => kickFlush(db, cfg, sender)));
  signal.addEventListener('abort', () => registerAgentFlusher(null));
  let busy = false;
  const tick = async () => {
    if (busy) return; // a slow tick is never doubled
    busy = true;
    try {
      const r = await pushTick(db, cfg, { ...deps, at, sender });
      if (r.queued || r.pushes) console.log(JSON.stringify({ level: 'info', message: 'push', ...r }));
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', message: 'push tick failed', err: String((e as Error).message ?? e).slice(0, 200) }));
    } finally { busy = false; }
  };
  const t = setInterval(() => { void tick(); }, 60_000);
  signal.addEventListener('abort', () => clearInterval(t));
}
