// Auto-approve per agent (Alex 2026-11-30): "under Team, under each person... a toggle for auto approve... if I go on
// vacation for 2 days, I trust Riley to go ahead and fix everything, I toggle on auto approve and she auto approves her
// tasks and works on it".
//
//   • The toggle (owner only, HQ Team → the agent): Off, On until Alex turns it off, or On until <date/time>. One row per
//     agent in hq_agent_autoapprove; every change, and an end date passing, is a row in hq_agent_autoapprove_log.
//   • Default is OFF (Alex 2026-11-30): an agent with no row (a new agent, or one never switched on) is off.
//   • While it is on, the decisions loop approves that agent's Waiting cards through the same path as Alex's Approve
//     in HQ (approveCard: decide() + the "go do it" task), decided by "Auto-approve (Alex)". That includes the cards
//     ALREADY waiting when he switched it on (Alex 2026-11-30: "include them"), except the kinds below. The agent then
//     does the work exactly as after a manual approve.
//   • Never auto-approved, even when on (holdReason): real purchases and payments (domains, inboxes, Wise / payroll,
//     anything that charges a card or moves money) and deleting (a safety default). Those stay Waiting with a line on
//     the card saying why. Sends to clients / prospects, launches and credit spend ARE approved (Alex's correction,
//     2026-11-30). Riley's fix cards (a patch, not money) are approved, and so is "Switch Off n8n Workflows" (Alex
//     2026-11-30: it may be auto-approved while the toggle is on; it only deactivates, never deletes).
//   • Visible: a banner on Decisions ("Auto-approve on for Riley until Tue 6 pm"), each approved card listed as
//     "Auto-approved", and Ada's morning brief lists what was auto-approved.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import { AGENT_NAMES, agentByName, type AgentName } from './agents.js';
import { decide, pendingDecisions, type DecisionCard, type HqAirtable, type Verdict } from './decisions.js';

/** Decided By on the Airtable card and the name on the task it makes. */
export const AUTO_BY = 'Auto-approve (Alex)';
/** The longest end date the toggle takes (a long trip; "until I turn it off" has no end). */
export const MAX_DAYS = 60;

export interface AutoApprove {
  agent: AgentName; on: boolean; until: string | null; setBy: string; setAt: string;
  /** "until Tue 6 pm" / "until you turn it off" / "" when off. */
  label: string;
}
export interface AutoApproveChange { on: boolean; until: string | null; by: string; note: string; at: string }

// ---------- what is never auto-approved (pure) ----------
// Alex 2026-11-30 (correction, same night): "if I have the toggle on, then yeah, it can spend money and send to clients
// and launch... unless it's like buying something, like buying domains... big purchases." So with the toggle on,
// sends (replies, client emails), launches and credit spend ARE approved. Only real purchases / payments and deleting
// (a safety default) wait for Alex.
/** Actions that wait for Alex even when the agent's auto-approve is on, and why (the line on the card). */
export const HOLD_ACTIONS: Record<string, string> = {
  'Approve Purchase': 'it buys something (a purchase)',
  'Approve Onboarding Purchase': 'it buys domains and inboxes',
  'Pay': 'it pays money out',
  'Buy': 'it buys something',
  'Send PPC Invoice': 'it bills a client (invoice approved and sent)',
  'Mark PPC Invoice Paid': 'it records a client payment and sends the invoice',
  // Anything an agent starts from chat waits for Alex's own tap (Alex 2026-12-02): a list-only pull spends list credits.
  'Start List Only': 'it starts work an agent asked for in chat (a list-only pull: list credits)',
  // Contracts (Alex 2026-12-03): a contract is resent, voided or changed only on Alex's own tap on that card.
  'Resend Contract': 'it sends a contract to a client (Dulcy Sign)',
  'Void Contract': 'it voids a client contract (Dulcy Sign)',
  'Change and Resend Contract': 'it changes a client contract and sends it (Dulcy Sign)',
};
/** The card's own words (title + proposed fix) that mean a purchase, a payment or deleting. */
const WORDS: [RegExp, string][] = [
  [/\b(buy|buys|buying|purchase|purchases|purchasing|pay|pays|paying|payment|payments|payroll|wise|charge|charges|charging|refund|transfer money|subscription|subscribe)\b|\border (new |more )?(inboxes|domains|accounts|mailboxes)\b|\bcheap inboxes order\b/i, 'it buys something or moves money'],
  [/\b(delete|deletes|deleting|deletion|erase|trash)\b|\bremove (the |all |these |those )?(records?|rows?|files?|campaigns?|leads?|contacts?|clients?)\b/i, 'it deletes something (kept for you as a safety default)'],
];
/** The banner's reminder of what still waits. */
export const STILL_WAITS = 'purchases, payments and deletes still wait for you';

/**
 * Why this card waits for Alex even with auto-approve on; null = auto-approve may approve it. Pure.
 * Order: the action's own rule, a money card (Ledger's pile: it may move money), then the card's words.
 */
export function holdReason(card: Pick<DecisionCard, 'action' | 'pile' | 'title' | 'fix' | 'isReply'>): string | null {
  const action = String(card.action ?? '').trim();
  if (HOLD_ACTIONS[action]) return HOLD_ACTIONS[action];
  if (card.pile === 'Money') return 'it is a money card (Ledger): it may move money';
  // A reply's Fix is the email text (it can neither buy nor delete): its words are not read as an action.
  if (card.isReply || action === 'Send Reply') return null;
  const words = `${card.title ?? ''}\n${card.fix ?? ''}`;
  for (const [re, why] of WORDS) if (re.test(words)) return why;
  return null;
}

// ---------- the label (pure) ----------
const NY = 'America/New_York';
/** "Tue 6 pm", "Tue 6:30 pm"; a week or more away adds the date ("Tue Dec 8, 6 pm"). US Eastern. Pure. */
export function untilText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const time = d.toLocaleTimeString('en-US', { timeZone: NY, hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s?([AP])M$/i, (_, x: string) => ` ${x.toLowerCase()}m`);
  const day = d.toLocaleDateString('en-US', { timeZone: NY, weekday: 'short' });
  const far = d.getTime() - now.getTime() >= 6 * 86_400_000;
  return far ? `${day} ${d.toLocaleDateString('en-US', { timeZone: NY, month: 'short', day: 'numeric' })}, ${time}` : `${day} ${time}`;
}
/** The banner line: "Auto-approve on for Riley until Tue 6 pm". Pure. */
export function bannerText(a: Pick<AutoApprove, 'agent' | 'label'>): string {
  return `Auto-approve on for ${a.agent} ${a.label} (${STILL_WAITS})`;
}
/** Is it on right now (on, and no end or the end still ahead)? Pure. */
export function isActive(a: { on: boolean; until: string | null }, now = new Date()): boolean {
  return a.on && (!a.until || Date.parse(a.until) > now.getTime());
}

// ---------- the stored toggle ----------
const rowOut = (r: any, now: Date): AutoApprove => {
  const until = r.until ? new Date(r.until).toISOString() : null;
  const on = isActive({ on: !!r.is_on, until }, now);
  return { agent: r.agent, on, until: on ? until : null, setBy: String(r.set_by ?? ''), setAt: new Date(r.set_at).toISOString(), label: on ? (until ? `until ${untilText(until, now)}` : 'until you turn it off') : '' };
};
const OFF = (agent: AgentName): AutoApprove => ({ agent, on: false, until: null, setBy: '', setAt: '', label: '' });

/** An end date that passed: the toggle goes off and the log says so (once). Returns the agents switched off. */
export async function expireAutoApprove(db: Db, now = new Date()): Promise<string[]> {
  const r = await db.query(`UPDATE hq_agent_autoapprove SET is_on=false, set_by='End date', set_at=$1 WHERE is_on AND until IS NOT NULL AND until <= $1 RETURNING agent, until`, [now]);
  for (const x of r.rows) await db.query(`INSERT INTO hq_agent_autoapprove_log (agent, is_on, until, set_by, note, at) VALUES ($1,false,$2,'End date','the end date passed',$3)`, [x.agent, x.until, now]);
  return r.rows.map((x) => String(x.agent));
}

/** Every agent's toggle (off when there is no row), after ending the ones whose end date passed. */
export async function autoApproveStates(db: Db, now = new Date()): Promise<AutoApprove[]> {
  await expireAutoApprove(db, now);
  const rows = (await db.query(`SELECT * FROM hq_agent_autoapprove`)).rows;
  return AGENT_NAMES.map((a) => { const r = rows.find((x) => x.agent === a); return r ? rowOut(r, now) : OFF(a); });
}
/** The agents with auto-approve on now. */
export async function activeAutoApprove(db: Db, now = new Date()): Promise<AutoApprove[]> {
  return (await autoApproveStates(db, now)).filter((a) => a.on);
}
/** The last changes for one agent (newest first). */
export async function autoApproveLog(db: Db, agent: AgentName, limit = 5): Promise<AutoApproveChange[]> {
  const r = await db.query(`SELECT * FROM hq_agent_autoapprove_log WHERE agent=$1 ORDER BY at DESC, id DESC LIMIT $2`, [agent, limit]);
  return r.rows.map((x) => ({ on: !!x.is_on, until: x.until ? new Date(x.until).toISOString() : null, by: String(x.set_by ?? ''), note: String(x.note ?? ''), at: new Date(x.at).toISOString() }));
}

/** Check a toggle change: { on: boolean, until?: ISO date-time or null }. Pure. */
export function validateChange(b: any, now = new Date()): { on: boolean; until: Date | null } | { error: string } {
  if (typeof b?.on !== 'boolean') return { error: 'on must be true or false' };
  if (!b.on) return { on: false, until: null };
  if (b.until === undefined || b.until === null || b.until === '') return { on: true, until: null };
  const t = Date.parse(String(b.until));
  if (!Number.isFinite(t)) return { error: 'until must be a date and time' };
  if (t <= now.getTime() + 60_000) return { error: 'the end must be in the future' };
  if (t > now.getTime() + MAX_DAYS * 86_400_000) return { error: `the end can be at most ${MAX_DAYS} days ahead (or leave it on until you turn it off)` };
  return { on: true, until: new Date(t) };
}

/** POST /hq/api/agents/<name>/auto-approve (the route checks owner). Every change is logged. */
export async function setAutoApprove(db: Db, agentName: string, body: any, by: string, now = new Date()): Promise<{ status: number; error?: string; state?: AutoApprove }> {
  const agent = agentByName(agentName);
  if (!agent) return { status: 404, error: 'no such agent' };
  const v = validateChange(body, now);
  if ('error' in v) return { status: 400, error: v.error };
  const who = String(by ?? '').slice(0, 80) || 'Alex';
  await db.query(`INSERT INTO hq_agent_autoapprove (agent, is_on, until, set_by, set_at) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (agent) DO UPDATE SET is_on=EXCLUDED.is_on, until=EXCLUDED.until, set_by=EXCLUDED.set_by, set_at=EXCLUDED.set_at`, [agent, v.on, v.until, who, now]);
  await db.query(`INSERT INTO hq_agent_autoapprove_log (agent, is_on, until, set_by, note, at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [agent, v.on, v.until, who, v.on ? (v.until ? `on until ${v.until.toISOString()}` : 'on until turned off') : 'off', now]);
  const state = (await autoApproveStates(db, now)).find((a) => a.agent === agent)!;
  return { status: 200, state };
}

// ---------- approving: the same path as Alex's Approve in HQ ----------
export interface ApproveDeps { db: Db; cfg: Config; at: Pick<HqAirtable, 'get' | 'update'> }
/**
 * decide() and, for a card that runs nothing, the "go do it" task on the agent's list (linked to the card), unless
 * tasks already wait on that card (taskWaits). The HQ route and auto-approve both use this.
 */
export async function approveCard(d: ApproveDeps, id: string, verdict: Verdict, user: HqUser, opts: { canSeeMoney: boolean; editedText?: string; wiseLink?: string }, now = new Date()) {
  const r = await decide(d.at, id, verdict, user.name, { ...opts, db: d.db }, now); // a locked card (Request changes) is refused
  let task: { id: number; agent: string; created: boolean; title: string } | undefined;
  if (!r.error && r.todo) {
    const { tasksForDecision } = await import('./taskWaits.js');
    // A card the task sync made for existing tasks (2026-11-30): those tasks move on (taskWaits.ts), no second task.
    const linked = await tasksForDecision(d.db, id);
    if (!linked.length) {
      const [{ fixIt }, { chatHandoff, handoffText }] = await Promise.all([import('./fixIt.js'), import('./cardChat.js')]);
      // The Agreed line from chat (and that chat as background) goes first; none = exactly as before (cardChat.ts).
      const h = await chatHandoff(d.db, id);
      task = (await fixIt(d.db, user, r.todo, { cfg: d.cfg, how: 'approved', fireKey: `decision:${id}`, ...(h ? { handoff: handoffText(h) } : {}) })).task; // approve = the agent does it
      // Link the task to its card so it closes when the agent marks the card Done (Alex 2026-11-30).
      if (task?.id) await d.db.query(`UPDATE hq_agent_tasks SET decision_rec=$2 WHERE id=$1 AND decision_rec IS NULL`, [task.id, id]).catch(() => undefined);
    }
  }
  return { ...r, task };
}

/** The person auto-approve acts as: the owner's own Approve, named "Auto-approve (Alex)". */
export const AUTO_USER: HqUser = { id: 0, email: '', name: AUTO_BY, role: 'owner' };

let running = false;
/**
 * The decisions loop calls this every tick. Agents with auto-approve on: their Waiting cards (also the ones already
 * waiting when it was switched on) are approved (approveCard, decided by AUTO_BY), unless holdReason says they wait for
 * Alex. No agent on = one Postgres read, no Airtable call.
 */
export async function autoApproveTick(db: Db, cfg: Config, at: Pick<HqAirtable, 'list' | 'get' | 'update'>, now = new Date()): Promise<{ approved: number; held: number }> {
  if (running) return { approved: 0, held: 0 };
  running = true;
  try {
    const on = await activeAutoApprove(db, now);
    if (!on.length) return { approved: 0, held: 0 };
    let approved = 0, held = 0;
    // A card Alex sent back with Request changes is locked until its revised card comes back: never approved (2026-12-02).
    const { lockedRecs } = await import('./cardLock.js');
    const locked = await lockedRecs(db);
    // A card that came back after a failure waits for Alex: auto-approve never retries it (2026-12-07).
    for (const x of (await db.query(`SELECT DISTINCT decision_rec FROM decision_retries`).catch(() => ({ rows: [] as any[] }))).rows) locked.add(String(x.decision_rec));
    for (const c of await pendingDecisions(at)) {
      const a = on.find((x) => x.agent === c.agent);
      if (!a || c.status !== 'Waiting') continue;
      if (locked.has(c.id)) { held++; continue; }
      if (holdReason(c)) { held++; continue; }
      const r = await approveCard({ db, cfg, at }, c.id, 'approve', AUTO_USER, { canSeeMoney: true }, now);
      if (r.error) continue; // decided elsewhere meanwhile: nothing to do
      await db.query(`INSERT INTO hq_autoapproved (decision_rec, agent, title, client, action, task_id, approved_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (decision_rec) DO NOTHING`,
        [c.id, c.agent, c.title.slice(0, 300), c.client.slice(0, 200), c.action, r.task?.id ?? null, now]);
      approved++;
    }
    return { approved, held };
  } finally { running = false; }
}

/** Why a waiting card of an agent with auto-approve on still waits (the line on the card); null = not that agent's / will be approved. */
export function waitLine(card: Pick<DecisionCard, 'agent' | 'action' | 'pile' | 'title' | 'fix' | 'isReply'> & { placeholders?: string[] }, on: AutoApprove[]): string | null {
  const a = on.find((x) => x.agent === card.agent);
  if (!a) return null;
  const why = holdReason(card);
  if (why) return `Auto-approve is on for ${a.agent}, but this one waits for you: ${why}.`;
  if (card.placeholders?.length) return `Auto-approve is on for ${a.agent}, but this reply has blanks to fill (${card.placeholders.join(', ')}): it waits for you.`;
  return null;
}

export interface AutoApproved { id: string; agent: string; title: string; client: string; action: string; taskId: number | null; at: string }
/** Cards auto-approved since a time, newest first (the Decisions list and Ada's brief). */
export async function autoApprovedSince(db: Db, since: Date, agents?: readonly string[], limit = 50): Promise<AutoApproved[]> {
  const r = await db.query(`SELECT * FROM hq_autoapproved WHERE approved_at >= $1 ${agents ? 'AND agent = ANY($3)' : ''} ORDER BY approved_at DESC LIMIT $2`, agents ? [since, limit, agents] : [since, limit]);
  return r.rows.map((x) => ({ id: x.decision_rec, agent: x.agent, title: x.title, client: x.client, action: x.action, taskId: x.task_id === null ? null : Number(x.task_id), at: new Date(x.approved_at).toISOString() }));
}
