// HQ client page, Alex's final walkthrough (2026-12-01):
//   - "Atlas's notes on this client": what to know about the client ("very particular about X"). Atlas writes it from
//     its own data: the client file (clients/<name>.md: lines about what the client wants, approves, never accepts), the
//     client health read (the card's problem and decision, the client record's health reasons) and the agents' recent
//     notes on the client's tasks. Atlas re-reads it at most once a day; the owner can edit it, and then the owner's text
//     stays (Atlas's newest read is kept beside it and can be taken back with "Use Atlas's notes"). Money lines are never
//     in Atlas's text (members read this box too). Stored in hq_client_notes, keyed by the client key.
//   - KPIs editable on the page (owner only): the promised meetings (Calls Booked KPI (Client), the client record's own
//     field, written to Airtable) and, for a client that answers its own replies, the interested-leads target: computed
//     from the KPI and the book rate ("10 meetings ÷ 20% book rate = 50 interested") unless the owner set it by hand
//     (hq_client_kpi). The page says which.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { clientFileFor } from '../agents/knowledge.js';
import { buildClients, cachedSource, clientKey, feedbackFor, _resetClientsCache, type ClientRow } from './clients.js';
import { val } from '../agents/emailsFields.js';

export const NOTES_LIMITS = { refreshMs: 24 * 3_600_000, maxText: 4_000, fileLines: 6, taskNotes: 3 } as const;
/** Airtable Workspace IDs "Calls Booked KPI (Client)" (number). */
export const KPI_CLIENT_FIELD = 'fldE9V35NjgxcecBx';
const WORKSPACES = 'tblcjRBGJEWh5KgOt';

const MONEY = /\$|\bfees?\b|\bprice|\bpricing\b|\brevenue\b|\binvoice|\bLTV\b|\bpaid\b|\bpays?\b|\bpaying\b|\bbilling\b|\bbilled\b|\bcommission/i;
/** What a client-file line must be about to be a note: what they want, approve, refuse or are touchy about. */
const WORTH = /particular|prefer|wants?\b|insist|approv|sign[- ]?off|confirm|never|do not|don't|must\b|only\b|careful|sensitive|hates?\b|dislike|likes?\b|no[- ]go|tone|handles? (the )?replies|answers? (its|their) own|front line|picky|strict|expects?/i;
const clean = (x: string) => x.replace(/\[[A-Z]{2,4}[^\]]*\]/g, '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').replace(/\s+([.,;])/g, '$1').trim();

/** The note-worthy lines of a client file (no money, no source keys), at most `max`. Pure. */
export function fileNotes(text: string, max: number = NOTES_LIMITS.fileLines): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? '').split('\n')) {
    const m = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const line = clean(m[1]);
    if (line.length < 25 || line.length > 400 || !WORTH.test(line) || MONEY.test(line) || /UNKNOWN|^Source keys|\bread 20\d\d/i.test(line)) continue;
    if (!out.includes(line)) out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

export interface NotesInput {
  /** The client file's text ('' = none). */ file: string;
  /** The card's health read. */ insight: { problem: string; decision: string } | null;
  /** The client record's Client Health Reasons ('' = none). */ healthReasons: string;
  /** The agents' latest notes on this client's tasks, newest first. */ taskNotes: { agent: string; title: string; note: string }[];
  /** The client's verdicts on booked calls. */ calls: { calls: number; qualified: number; unqualified: number; noShow: number } | null;
  /** Who answers the replies. */ selfReply: boolean;
}
/** Atlas's notes: short lines, most useful first. Never money. Pure. */
export function atlasNotesText(x: NotesInput): string {
  const lines: string[] = [];
  for (const l of fileNotes(x.file)) lines.push(l);
  if (x.selfReply) lines.push('The client answers its own replies: judge it on interested leads, not meetings.');
  if (x.insight) lines.push(`Health now: ${x.insight.problem} ${x.insight.decision}`.trim());
  const reasons = clean(x.healthReasons);
  if (reasons && !MONEY.test(reasons)) lines.push(`Health reasons on the client record: ${reasons.slice(0, 300)}`);
  if (x.calls && x.calls.calls) lines.push(`Their verdict on booked calls: ${x.calls.qualified} qualified, ${x.calls.unqualified} unqualified, ${x.calls.noShow} no-show (of ${x.calls.calls}).`);
  for (const t of x.taskNotes.slice(0, NOTES_LIMITS.taskNotes)) if (!MONEY.test(t.note)) lines.push(`${t.agent} (${t.title.slice(0, 60)}): ${t.note.slice(0, 200)}`);
  return lines.length ? lines.map((l) => `- ${l}`).join('\n') : '';
}

export interface ClientNotesView {
  key: string; text: string; source: 'atlas' | 'owner'; atlasText: string; atlasAt: string | null; editedBy: string; updatedAt: string | null;
}
const view = (key: string, r: any | undefined): ClientNotesView => ({
  key, text: String(r?.text ?? ''), source: r?.source === 'owner' ? 'owner' : 'atlas', atlasText: String(r?.atlas_text ?? ''),
  atlasAt: r?.atlas_at ? new Date(r.atlas_at).toISOString() : null, editedBy: String(r?.edited_by ?? ''), updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
});
export async function readNotes(db: Db, key: string): Promise<ClientNotesView> {
  return view(key, (await db.query(`SELECT * FROM hq_client_notes WHERE client_key=$1`, [key])).rows[0]);
}
/** Atlas's newest read saved; the shown text follows it unless the owner edited the box. */
export async function saveAtlasNotes(db: Db, key: string, atlasText: string, now = new Date()): Promise<ClientNotesView> {
  const t = atlasText.slice(0, NOTES_LIMITS.maxText);
  const r = await db.query(
    `INSERT INTO hq_client_notes (client_key, text, source, atlas_text, atlas_at, updated_at) VALUES ($1,$2,'atlas',$2,$3,$3)
     ON CONFLICT (client_key) DO UPDATE SET atlas_text=$2, atlas_at=$3,
       text=CASE WHEN hq_client_notes.source='owner' THEN hq_client_notes.text ELSE $2 END,
       updated_at=CASE WHEN hq_client_notes.source='owner' THEN hq_client_notes.updated_at ELSE $3 END
     RETURNING *`, [key, t, now]);
  return view(key, r.rows[0]);
}
/** The owner's own text (empty text = back to Atlas's notes). */
export async function saveOwnerNotes(db: Db, key: string, text: string, by: string, now = new Date()): Promise<ClientNotesView> {
  const t = String(text ?? '').replace(/\u0000/g, '').trim().slice(0, NOTES_LIMITS.maxText);
  const r = t
    ? await db.query(`INSERT INTO hq_client_notes (client_key, text, source, edited_by, updated_at) VALUES ($1,$2,'owner',$3,$4)
        ON CONFLICT (client_key) DO UPDATE SET text=$2, source='owner', edited_by=$3, updated_at=$4 RETURNING *`, [key, t, by.slice(0, 80), now])
    : await db.query(`INSERT INTO hq_client_notes (client_key, source, updated_at) VALUES ($1,'atlas',$2)
        ON CONFLICT (client_key) DO UPDATE SET text=hq_client_notes.atlas_text, source='atlas', edited_by='', updated_at=$2 RETURNING *`, [key, now]);
  return view(key, r.rows[0]);
}

/** The inputs for one client (the client file by its EmailBison workspace, the agents' task notes). */
async function notesInput(db: Db, knowledgeDir: string, c: ClientRow, src: Awaited<ReturnType<typeof cachedSource>>): Promise<NotesInput> {
  let file = '';
  for (const w of c.workspaces) { const f = w.bisonId ? clientFileFor(knowledgeDir, Number(w.bisonId)) : null; if (f) { file = f.text; break; } }
  const rows = (await db.query(
    `SELECT agent, title, progress_note, client FROM hq_agent_tasks WHERE progress_note <> '' AND client <> '' AND agent NOT IN ('Ledger','Sienna')
     ORDER BY updated_at DESC LIMIT 300`)).rows;
  const taskNotes = rows.filter((r) => clientKey(String(r.client)) === c.key).map((r) => ({ agent: String(r.agent), title: String(r.title), note: String(r.progress_note) }));
  const wsRecs = src.ws.filter((w) => c.workspaces.some((x) => x.id === w.id));
  const healthReasons = wsRecs.map((w) => val(w.fields['Client Health Reasons'])).filter(Boolean).join(' ');
  const bisons = c.workspaces.map((w) => w.bisonId).filter(Boolean);
  const fb = feedbackFor(src.feedback, bisons);
  return { file, insight: c.insight, healthReasons, taskNotes, calls: fb, selfReply: c.selfReply };
}

/** GET /clients/<rec>/notes: the box, Atlas re-reading first when its read is older than a day (or refresh). */
export async function clientNotes(at: HqAirtable, db: Db, knowledgeDir: string, rec: string, opts: { refresh?: boolean } = {}, now = new Date()): Promise<ClientNotesView | null> {
  const src = await cachedSource(at, db);
  const c = buildClients(src, false, now).find((r) => r.workspaces.some((w) => w.id === rec));
  if (!c) return null;
  const cur = await readNotes(db, c.key);
  if (!opts.refresh && cur.atlasAt && now.getTime() - Date.parse(cur.atlasAt) < NOTES_LIMITS.refreshMs) return cur;
  return saveAtlasNotes(db, c.key, atlasNotesText(await notesInput(db, knowledgeDir, c, src)), now);
}
/** POST /clients/<rec>/notes {text} (owner only, checked in the route). */
export async function editClientNotes(at: HqAirtable, db: Db, rec: string, text: unknown, by: string): Promise<ClientNotesView | null> {
  const src = await cachedSource(at, db);
  const c = buildClients(src, false).find((r) => r.workspaces.some((w) => w.id === rec));
  return c ? saveOwnerNotes(db, c.key, String(text ?? ''), by) : null;
}

// ---------- KPIs (owner only) ----------
export async function handInterestedTargets(db: Db): Promise<Record<string, number>> {
  const r = await db.query(`SELECT client_key, interested_target FROM hq_client_kpi WHERE interested_target IS NOT NULL`);
  return Object.fromEntries(r.rows.map((x) => [String(x.client_key), Number(x.interested_target)]));
}
/** A KPI number from the page: a whole number 1-1000, or null to clear. */
export function kpiNumberIn(x: unknown): number | null | undefined {
  if (x === null || x === '') return null;
  if (x === undefined) return undefined;
  const n = Number(x);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : NaN;
}
/**
 * POST /clients/<rec>/kpi {meetings?, interestedTarget?} (owner only, checked in the route). meetings writes the client
 * record's Calls Booked KPI (Client) on its main record (null clears it); interestedTarget sets (or, null, clears) the
 * hand-set interested target kept in HQ.
 */
export async function setClientKpi(at: HqAirtable, db: Db, rec: string, body: any, by: string): Promise<{ status: number; error?: string; ok?: boolean }> {
  const meetings = kpiNumberIn(body?.meetings); const interested = kpiNumberIn(body?.interestedTarget);
  if (Number.isNaN(meetings) || Number.isNaN(interested)) return { status: 400, error: 'a whole number from 1 to 1000 (or empty to clear)' };
  if (meetings === undefined && interested === undefined) return { status: 400, error: 'nothing to change' };
  const src = await cachedSource(at, db);
  const c = buildClients(src, false).find((r) => r.workspaces.some((w) => w.id === rec));
  if (!c) return { status: 404, error: 'no such client' };
  if (meetings !== undefined) await at.update(WORKSPACES, c.id, { [KPI_CLIENT_FIELD]: meetings });
  if (interested !== undefined) {
    if (c.kpiMode !== 'interested') return { status: 409, error: 'this client is judged on meetings, not interested leads' };
    await db.query(`INSERT INTO hq_client_kpi (client_key, interested_target, set_by, set_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (client_key) DO UPDATE SET interested_target=$2, set_by=$3, set_at=now()`, [c.key, interested, by.slice(0, 80)]);
  }
  _resetClientsCache();
  return { status: 200, ok: true };
}
