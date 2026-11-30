// Campaign plan requests from Airtable (Alex, 2026-11-30): "I don't know why you're asking me to click a button. I'm
// giving you permission to go ahead and do it." Claude Code sessions (Ada outside HQ) can write Airtable but cannot reach
// HQ's API. So they add a row to the Airtable table "Campaign Plan Requests" (Status New); the Airtable bridge loop picks
// New rows up on its next tick (30 s poll, or at once when the table's Airtable automation sends the bridge's
// engine_action hook) and calls the SAME createPlan as HQ's "New campaign" button and chat's start_plan: the same
// ATLAS_CAMPAIGNS gate, per-client cap, brief limit and audit (actor "<Requested By> via Airtable request"). It writes
// Status (Started / Refused), Plan # and Engine Message back. No other table was fitting (repo grep 2026-11-30: no
// "Campaign Requests" / "Plan Request" / "New Campaign Request" table); the table is NOT created by the engine: Alex
// creates it once (fields: `airtable-plan-requests-setup --print`).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import { BRIEF_MAX, createPlan } from '../hq/centerActions.js';
import { cachedCampaigns, clientIndex, WORKSPACES_T } from '../hq/campaigns.js';

/** The table and its fields, by name (the engine does not keep IDs for a table it did not make). */
export const PLAN_REQUESTS = {
  table: 'Campaign Plan Requests',
  f: { client: 'Client', brief: 'Brief', requestedBy: 'Requested By', status: 'Status', planNo: 'Plan #', message: 'Engine Message' },
  status: { new: 'New', started: 'Started', refused: 'Refused' },
} as const;

/** The exact fields Alex creates (printed by `airtable-plan-requests-setup --print`; written into GUIDE.md too). */
export const PLAN_REQUEST_FIELDS: { name: string; type: string; options?: string; note: string }[] = [
  { name: PLAN_REQUESTS.f.brief, type: 'Long text', note: 'Primary field. What the campaign should be about, in Alex\'s words (max 2,000 characters).' },
  { name: PLAN_REQUESTS.f.client, type: 'Link to another record', options: 'links to "Workspace IDs"; one record only (turn off "Allow linking to multiple records")', note: 'The client (its Active Workspace IDs record).' },
  { name: PLAN_REQUESTS.f.requestedBy, type: 'Single line text', note: 'Who asked, e.g. "Ada (Claude Code) for Alex". Goes into the audit as "<Requested By> via Airtable request".' },
  { name: PLAN_REQUESTS.f.status, type: 'Single select', options: 'New, Started, Refused (exactly these names)', note: 'New = waiting for the engine. The engine sets Started or Refused. Set back to New to try again.' },
  { name: PLAN_REQUESTS.f.planNo, type: 'Number', options: 'integer (0 decimal places)', note: 'Written by the engine: the campaign plan number.' },
  { name: PLAN_REQUESTS.f.message, type: 'Long text', note: 'Written by the engine: what happened, or why it was refused.' },
];

export function planRequestsSetupText(): string {
  const rows = PLAN_REQUEST_FIELDS.map((x) => `  - ${x.name}: ${x.type}${x.options ? ` (${x.options})` : ''}. ${x.note}`);
  return [`Create this table once in the Dulcy base (the engine never creates it):`, `Table: ${PLAN_REQUESTS.table}`, ...rows, '',
    'Optional, for an instant start: an Airtable automation on this table ("When a record matches conditions": Status is New) that sends the',
    'same "engine_action" webhook the Engine buttons send (/hooks/airtable). Without it the engine polls every AIRTABLE_POLL_MS (30 s) while',
    'the bridge is on its timer, or at the hourly backup sweep once the Airtable hook is connected.',
    '', 'Nothing was created: this only prints the schema.'].join('\n');
}

const tableRef = () => encodeURIComponent(PLAN_REQUESTS.table);
const str = (x: unknown) => (Array.isArray(x) ? x.join(', ') : String(x ?? '')).trim();

export interface PlanRequest { id: string; clientRecs: string[]; brief: string; requestedBy: string; status: string }
/** One Airtable row → a request. Pure. */
export function readRequest(r: AirtableRecord): PlanRequest {
  const f = r.fields as Record<string, unknown>;
  const c = f[PLAN_REQUESTS.f.client];
  return { id: r.id, clientRecs: Array.isArray(c) ? c.map(String).filter((x) => /^rec/.test(x)) : [], brief: str(f[PLAN_REQUESTS.f.brief]), requestedBy: str(f[PLAN_REQUESTS.f.requestedBy]), status: str(f[PLAN_REQUESTS.f.status]) };
}
/** The audit actor (Alex: "<Requested By> via Airtable request"). Pure. */
export const requestActor = (by: string) => `${by.replace(/\s+/g, ' ').trim().slice(0, 80) || 'UNKNOWN requester'} via Airtable request`;
/** The note createPlan keeps in its audit row: it finds a request already started (a crash before the write-back). */
export const requestNote = (recId: string) => `Airtable plan request ${recId}`;

/** Why a request cannot start, before createPlan is asked (null = go). Pure. */
export function requestProblem(r: PlanRequest): string | null {
  if (r.clientRecs.length !== 1) return r.clientRecs.length ? `Link exactly one client (${r.clientRecs.length} are linked).` : 'Link the client (Client field is empty).';
  const b = r.brief.replace(/\s+/g, ' ').trim();
  if (b.length < 3) return 'Write a brief: what should this campaign be about?';
  if (b.length > BRIEF_MAX) return `Keep the brief under ${BRIEF_MAX.toLocaleString('en-US')} characters.`;
  return null;
}

type Start = (at: Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>, db: Db, cfg: Config, body: any, actor: string) => Promise<{ status: number; body: unknown }>;
/** A missing table (Alex has not created it yet) is not an error every 30 s: looked at again after this long. */
const MISSING_BACKOFF_MS = 60 * 60_000;
let missingUntil = 0;
export function _resetPlanRequests() { missingUntil = 0; }

/**
 * One bridge pass: every New request (at most `max`) → createPlan → Status / Plan # / Engine Message written back.
 * A request already started (its audit row exists) is only written back, never started twice. Returns what it did.
 */
export async function pollPlanRequests(db: Db, cfg: Config, at: Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>, o: { max?: number; start?: Start; now?: number } = {}): Promise<{ started: number; refused: number; skipped?: string }> {
  const now = o.now ?? Date.now();
  if (now < missingUntil) return { started: 0, refused: 0, skipped: 'table missing (checked again within the hour)' };
  let rows: AirtableRecord[];
  try {
    rows = await at.list(tableRef(), `{${PLAN_REQUESTS.f.status}}='${PLAN_REQUESTS.status.new}'`, Object.values(PLAN_REQUESTS.f), o.max ?? 5, { byName: true });
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    if (/HTTP (404|422)|NOT_FOUND|UNKNOWN_FIELD/i.test(m)) {
      missingUntil = now + MISSING_BACKOFF_MS;
      console.error(JSON.stringify({ level: 'warn', message: `Airtable "${PLAN_REQUESTS.table}" not readable (not created yet?); looked at again in an hour`, err: m.slice(0, 200) }));
      return { started: 0, refused: 0, skipped: 'table missing' };
    }
    throw e;
  }
  const start = o.start ?? createPlan;
  const reqs = rows.map(readRequest).filter((r) => r.status === PLAN_REQUESTS.status.new).slice(0, o.max ?? 5);
  let started = 0, refused = 0;
  if (!reqs.length) return { started, refused };
  const src = await cachedCampaigns(at as any, db, true);
  const idx = clientIndex(src.ws);
  const write = (id: string, fields: Record<string, unknown>) => at.update(tableRef(), id, fields);
  for (const r of reqs) {
    // Started before (the write-back failed)? Write it back, never start a second plan.
    const prev = (await db.query(`SELECT changes FROM hq_settings_log WHERE action='center:plan-create' AND changes->>'note' = $1 ORDER BY id DESC LIMIT 1`, [requestNote(r.id)])).rows[0];
    if (prev) {
      await write(r.id, { [PLAN_REQUESTS.f.status]: PLAN_REQUESTS.status.started, [PLAN_REQUESTS.f.planNo]: Number(prev.changes?.planId) || null, [PLAN_REQUESTS.f.message]: `Started: plan #${prev.changes?.planId} (found on a later check).` });
      started++; continue;
    }
    const problem = requestProblem(r);
    const ref = problem ? null : idx.get(r.clientRecs[0]);
    const why = problem ?? (!ref ? `The linked client was not found in Workspace IDs (${WORKSPACES_T}).` : !ref.active ? `${ref.name} is not an Active client.` : null);
    if (why) { await write(r.id, { [PLAN_REQUESTS.f.status]: PLAN_REQUESTS.status.refused, [PLAN_REQUESTS.f.message]: `Refused: ${why} Nothing was started. Fix it and set Status back to New.` }); refused++; continue; }
    const res = await start(at, db, cfg, { client: ref!.key, brief: r.brief, confirm: true, note: requestNote(r.id) }, requestActor(r.requestedBy));
    const body = res.body as { ok?: boolean; planId?: number; message?: string; error?: string };
    if (res.status === 200 && body.planId) {
      await write(r.id, { [PLAN_REQUESTS.f.status]: PLAN_REQUESTS.status.started, [PLAN_REQUESTS.f.planNo]: Number(body.planId), [PLAN_REQUESTS.f.message]: String(body.message ?? `Started: plan #${body.planId}.`).slice(0, 2000) });
      started++;
    } else {
      await write(r.id, { [PLAN_REQUESTS.f.status]: PLAN_REQUESTS.status.refused, [PLAN_REQUESTS.f.message]: `Refused: ${String(body.error ?? `HTTP ${res.status}`).slice(0, 1500)} Nothing was started. Set Status back to New to try again.` });
      refused++;
    }
  }
  return { started, refused };
}
