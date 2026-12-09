// Signed task-update links (2026-11-29). An agent routine (Riley, Sienna) runs in its own cloud session
// with no database and no HQ sign-in, so it could never move its HQ task: Riley was started 5 times and
// its tasks still read "Not started". Each start now carries, per HQ task, a link the routine POSTs to:
//
//   POST <ENGINE_PUBLIC_URL>/agent-task/<id>?a=<agent>&e=<expiry>&s=<signature>
//   {"status": "in_progress" | "waiting_alex" | "done" | "failed", "step": 2, "total": 5, "label": "…", "note": "…", "eta_minutes": 90}
//   (2026-11-30: "failed" = it could not be done, the note says why; HQ shows "Failed". eta_minutes = the agent's own
//   estimate of the time left, 1 to 20160; it shows as "Riley's estimate · expected by …".)
//
//   • the signature is an HMAC (a key derived from ENGINE_SECRET, nothing new stored) over the task id,
//     the agent and the expiry (72 hours); checked with a timing-safe compare; the agent must own the task;
//   • only status, steps (0 ≤ step ≤ total ≤ 50) and the one-line note (≤ 300) can change: never the
//     title, agent, client or link; at most 30 updates per task per hour;
//   • answers {ok, status}; logs no link, no signature; the open HQ pages move at once (SSE).
import { TRANSCRIPT_MAX, afterEdit, checkChapters, requestFrameSync, saveTranscript } from './contentEditor.js';
import type http from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { agentByName } from './agents.js';
import { upsertAgentTask } from './agentTasks.js';
import { checkSteps } from './taskProgress.js';

export const TASK_LINK = { ttlMs: 72 * 3_600_000, perHour: 30, noteMax: 300, bodyMax: 4_000, transcriptBodyMax: 200_000 } as const;
const STATUSES = new Set(['in_progress', 'waiting_alex', 'done', 'failed']);
const ALLOWED = new Set(['status', 'step', 'total', 'label', 'note', 'eta_minutes', 'action', 'transcript', 'chapters']);
/** Actions a link may ask for (2026-12-07): sync_frameio = Sienna's Sync Frame.io on her edit / clips task.
 *  save_transcript (2026-12-09) = the cut transcript + chapters of her edit, for the YouTube details. */
const ACTIONS = new Set(['sync_frameio', 'save_transcript']);
export const ETA_MINUTES_MAX = 20_160;

const linkKey = (cfg: Pick<Config, 'engineSecret'>) => createHash('sha256').update(`agent-task-link:${cfg.engineSecret}`).digest();
export function taskLinkSig(cfg: Pick<Config, 'engineSecret'>, id: number, agent: string, exp: number): string {
  return createHmac('sha256', linkKey(cfg)).update(`${id}.${agent}.${exp}`).digest('base64url');
}
/** The link for one task, valid 72 hours from `now`. */
export function taskLinkUrl(cfg: Pick<Config, 'engineSecret' | 'enginePublicUrl'>, id: number, agent: string, now = Date.now()): string {
  const exp = Math.floor((now + TASK_LINK.ttlMs) / 1000);
  return `${cfg.enginePublicUrl}/agent-task/${id}?a=${encodeURIComponent(agent)}&e=${exp}&s=${taskLinkSig(cfg, id, agent, exp)}`;
}
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Is this link valid now: a known agent, not expired, at most 72 h ahead, the right signature? Pure. */
export function taskLinkOk(cfg: Pick<Config, 'engineSecret'>, id: number, a: string | null, e: string | null, s: string | null, now = Date.now()): boolean {
  const exp = Number(e);
  if (!Number.isInteger(id) || id <= 0 || !a || agentByName(a) !== a || !Number.isInteger(exp) || !s || s.length > 100) return false;
  const nowSec = Math.floor(now / 1000);
  if (exp < nowSec || exp > nowSec + TASK_LINK.ttlMs / 1000 + 60) return false;
  return same(taskLinkSig(cfg, id, a, exp), s);
}

/** The one line each start carries under a task's link. */
export const taskLinkHowTo = (link: string) =>
  `Update this task as you work: POST {status:'in_progress', eta_minutes, step:0, total} at start, {step,total,label,note} after each step, {status:'done', note} at the end ({status:'failed', note:'why'} if it cannot be done) (curl -X POST -H 'content-type: application/json' -d '{...}' '${link}')`;

export type TaskUpdate = { status?: 'in_progress' | 'waiting_alex' | 'done' | 'failed'; steps?: { step: number; total: number; label?: string }; note?: string; etaMinutes?: number; action?: 'sync_frameio' | 'save_transcript'; transcript?: string; chapters?: string };
/** Check a body: only status / step / total / label / note. Pure. */
export function checkTaskUpdate(b: unknown): TaskUpdate | { error: string } {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'send a JSON object' };
  const o = b as Record<string, unknown>;
  const bad = Object.keys(o).filter((k) => !ALLOWED.has(k));
  if (bad.length) return { error: `only status, step, total, label, note, eta_minutes and action can be sent (not ${bad.slice(0, 5).join(', ')})` };
  const out: TaskUpdate = {};
  if (o.status !== undefined) { if (typeof o.status !== 'string' || !STATUSES.has(o.status)) return { error: 'status must be in_progress, waiting_alex, done or failed' }; out.status = o.status as TaskUpdate['status']; }
  if (o.eta_minutes !== undefined) {
    if (typeof o.eta_minutes !== 'number' || !Number.isInteger(o.eta_minutes) || o.eta_minutes < 1 || o.eta_minutes > ETA_MINUTES_MAX) return { error: `eta_minutes must be a whole number, 1 to ${ETA_MINUTES_MAX}` };
    out.etaMinutes = o.eta_minutes;
  }
  if (o.step !== undefined || o.total !== undefined) {
    const c = checkSteps({ step: o.step, total: o.total, label: o.label });
    if (!c || 'error' in c) return { error: c ? c.error : 'step and total, please' };
    out.steps = c;
  } else if (o.label !== undefined) return { error: 'a label goes with step and total' };
  if (o.note !== undefined) {
    if (typeof o.note !== 'string') return { error: 'note must be text' };
    const n = o.note.replace(/\s+/g, ' ').trim();
    if (n.length > TASK_LINK.noteMax) return { error: `note at most ${TASK_LINK.noteMax} characters` };
    out.note = n;
  }
  if (o.action !== undefined) { if (typeof o.action !== 'string' || !ACTIONS.has(o.action)) return { error: 'action must be sync_frameio or save_transcript' }; out.action = o.action as TaskUpdate['action']; }
  if (out.action === 'save_transcript') {
    if (typeof o.transcript !== 'string' || !o.transcript.trim()) return { error: 'save_transcript needs the transcript text' };
    if (o.transcript.length > TRANSCRIPT_MAX) return { error: `transcript at most ${TRANSCRIPT_MAX} characters` };
    const ch = checkChapters(typeof o.chapters === 'string' ? o.chapters : '');
    if (typeof ch !== 'string') return ch;
    out.transcript = o.transcript.trim(); out.chapters = ch;
  } else if (o.transcript !== undefined || o.chapters !== undefined) return { error: 'transcript and chapters go with action save_transcript' };
  if (out.status === 'failed' && !out.note) return { error: 'a failed task needs a note: why' };
  if (!out.status && !out.steps && out.note === undefined && out.etaMinutes === undefined && !out.action) return { error: 'nothing to change: status, step + total, note, eta_minutes or action' };
  return out;
}

/** Apply one update for the task the link names. HTTP status + answer. */
export async function applyTaskLink(db: Db, id: number, agent: string, body: unknown, now = new Date()): Promise<{ status: number; body: Record<string, unknown> }> {
  const u = checkTaskUpdate(body);
  if ('error' in u) return { status: 400, body: { ok: false, error: u.error } };
  const t = (await db.query(`SELECT id, agent, title, source_key, status FROM hq_agent_tasks WHERE id=$1`, [id])).rows[0];
  if (!t || t.agent !== agent) return { status: 403, body: { ok: false, error: 'bad or expired link' } };
  if (!t.source_key) return { status: 409, body: { ok: false, error: 'this task cannot be updated by link' } };
  await db.query(`DELETE FROM hq_agent_task_link_updates WHERE at < $1::timestamptz - interval '1 day'`, [now]);
  const n = Number((await db.query(`SELECT count(*)::int AS n FROM hq_agent_task_link_updates WHERE task_id=$1 AND at > $2::timestamptz - interval '1 hour'`, [id, now])).rows[0].n);
  if (n >= TASK_LINK.perHour) return { status: 429, body: { ok: false, error: `at most ${TASK_LINK.perHour} updates per task per hour` } };
  // Sienna's Sync Frame.io (2026-12-07): only on her edit:<rec> / clips:<rec> task, only with the engine on.
  let synced: { ok: boolean; message: string } | null = null;
  if (u.action === 'sync_frameio') {
    const vid = /^(?:edit|clips):(rec[A-Za-z0-9]{14})$/.exec(String(t.source_key))?.[1];
    if (!vid) return { status: 409, body: { ok: false, error: 'sync_frameio works only on a video edit or clips task' } };
    synced = await requestFrameSync(vid);
    if (!synced.ok) return { status: 409, body: { ok: false, error: synced.message } };
    if (!u.status && !u.steps && u.note === undefined && u.etaMinutes === undefined) {
      await db.query(`INSERT INTO hq_agent_task_link_updates (task_id, at) VALUES ($1, $2)`, [id, now]);
      return { status: 200, body: { ok: true, status: t.status, sync: synced.message } };
    }
  }
  if (u.action === 'save_transcript') {
    const vid = /^edit:(rec[A-Za-z0-9]{14})$/.exec(String(t.source_key))?.[1];
    if (!vid) return { status: 409, body: { ok: false, error: 'save_transcript works only on a video edit task' } };
    const saved = await saveTranscript(vid, u.transcript!, u.chapters!);
    if (!saved.ok) return { status: 409, body: { ok: false, error: saved.message } };
    synced = saved;
    if (!u.status && !u.steps && u.note === undefined && u.etaMinutes === undefined) {
      await db.query(`INSERT INTO hq_agent_task_link_updates (task_id, at) VALUES ($1, $2)`, [id, now]);
      return { status: 200, body: { ok: true, status: t.status, saved: saved.message } };
    }
  }
  const r = await upsertAgentTask(db, {
    agent: t.agent, key: t.source_key, title: t.title,
    // "failed" is shown as Failed (the note says why): still not done, so it stays on the list for a person.
    ...(u.status === 'failed' ? { status: 'in_progress' as const, waitingOn: { kind: 'failed' as const, label: 'Failed' } } : u.status ? { status: u.status } : {}),
    ...(u.note !== undefined ? { note: u.note } : {}), ...(u.steps ? { progress: u.steps } : {}),
    ...(u.etaMinutes !== undefined ? { etaAt: new Date(now.getTime() + u.etaMinutes * 60_000) } : {}),
    ...(u.status === 'done' ? { job: null, waitingUntil: null } : {}),
  });
  if ('error' in r) return { status: 400, body: { ok: false, error: r.error } };
  await db.query(`INSERT INTO hq_agent_task_link_updates (task_id, at) VALUES ($1, $2)`, [id, now]);
  // Sienna finished a full-video edit (2026-12-07): the thumbnail and the YouTube details start by themselves.
  const vid = /^edit:(rec[A-Za-z0-9]{14})$/.exec(String(t.source_key))?.[1];
  if (vid && u.status === 'done' && t.status !== 'done') await afterEdit(vid);
  return { status: 200, body: { ok: true, status: r.status, ...(synced ? { [u.action === 'save_transcript' ? 'saved' : 'sync']: synced.message } : {}) } };
}

async function readSmall(req: http.IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) return null; chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}
const answer = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** POST /agent-task/<id> on the engine host. True when the path was this route. */
export async function handleTaskLink(db: Db, cfg: Pick<Config, 'engineSecret'>, req: http.IncomingMessage, res: http.ServerResponse, url: URL, now = Date.now()): Promise<boolean> {
  const m = url.pathname.match(/^\/agent-task\/(\d{1,15})$/);
  if (!m) return false;
  if (req.method !== 'POST') { answer(res, 405, { ok: false, error: 'POST only' }); return true; }
  const id = Number(m[1]); const a = url.searchParams.get('a');
  if (!taskLinkOk(cfg, id, a, url.searchParams.get('e'), url.searchParams.get('s'), now)) { answer(res, 403, { ok: false, error: 'bad or expired link' }); return true; }
  // A transcript is long (2026-12-09); every other update stays small. The link is signed and rate-limited either way.
  const raw = await readSmall(req, TASK_LINK.transcriptBodyMax);
  if (raw !== null && raw.length > TASK_LINK.bodyMax && !/"action"\s*:\s*"save_transcript"/.test(raw)) { answer(res, 413, { ok: false, error: 'body too large' }); return true; }
  if (raw === null) { answer(res, 413, { ok: false, error: 'body too large' }); return true; }
  let body: unknown; try { body = JSON.parse(raw || '{}'); } catch { answer(res, 400, { ok: false, error: 'invalid JSON' }); return true; }
  const r = await applyTaskLink(db, id, a!, body, new Date(now));
  if (r.status === 200) console.log(JSON.stringify({ level: 'info', message: 'agent task updated by link', taskId: id, agent: a, status: r.body.status }));
  answer(res, r.status, r.body);
  return true;
}
