// The agent-area link (Airtable → Postgres step 2, 2026-12-11). A cloud agent session (Riley, Sienna) has no database
// and wrote its Decisions cards and System Issues straight into Airtable. Once those tables live in Postgres, it uses this
// signed link instead (each start carries one, made like the HQ task links: 72 hours, one agent, an HMAC from
// ENGINE_SECRET, nothing new stored). It works the same before and after a move: the engine's own client decides where
// the row lives.
//
//   POST <ENGINE_PUBLIC_URL>/agent-area?a=<agent>&e=<expiry>&s=<signature>
//   {"op":"list","table":"decisions","formula":"{Status}='Waiting'","fields":["Title","Status"],"max":50}
//   {"op":"get","table":"issues","id":"rec…"}
//   {"op":"create","table":"decisions","fields":{"Title":"…","Issue":"…","Proposed Fix":"…","Action":"None"}}
//   {"op":"update","table":"issues","id":"rec…","fields":{"Status":"Applied","Result":"…"}}
//   {"op":"create","table":"memory","fields":{"kind":"did","title":"Fixed the Reply Agent 500","detail":"…"}}
//   {"op":"report","summary":"line 1\nline 2\nline 3"}
//   {"op":"report","thread":123,"task":45,"summary":"the answer, result first"}   (deep work: into that exact chat)
//
// Shared memory (Alex 2026-12-11: "If I ask Riley 'what did you fix the other day?' it should know"): "memory" is
// create-only, always as the link's agent (source routine); "report" posts the run's summary into that agent's HQ chat
// with Alex (agentMessage, an unread update) and saves it as a memory line. A System Issue set to Fixed / Applied through
// the link also leaves a `did` line for the agent. Deep work (Alex 2026-12-11): "thread" puts the report into that exact HQ
// chat (the one Alex asked in, named in the start); it must be the link agent's own chat with a person (403 otherwise),
// and a chat that no longer exists falls back to the agent's main chat. A thread report may be longer (DEEP_REPORT_MAX).
//
// Rules (the approval rules do not change):
//   • tables: decisions, issues (System Issues), activity (Activity Log). Not Reply Agent Events.
//   • a card is always made as the link's own agent, with Status New; an agent may change only its own card, only
//     while it is New or Waiting, and never its Status, who decided, when, the Slack thread or the Result: only Alex
//     (HQ, Slack) approves;
//   • activity: add a line only (as the link's agent); System Issues: add and change (Riley's own table);
//   • at most 200 calls per agent per hour; a body of at most 200 KB; no link or signature is ever logged.
import type http from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient } from '../providers/airtable.js';
import { agentByName } from '../hq/agents.js';
import { areaField, areaTable, type AreaTable } from './spec.js';
import { addMemory, addMemorySafe, etTime, MEMORY_KINDS } from '../hq/agentMemory.js';
import { agentMessage } from '../hq/agentMessages.js';

export const AREA_LINK = { ttlMs: 72 * 3_600_000, perHour: 200, bodyMax: 200_000, maxList: 200 } as const;
const TABLES = new Set(['decisions', 'issues', 'activity']);
/** A run report: at most this many characters (about 3 short lines are asked for). */
export const REPORT_MAX = 2000;
/** A deep-work answer into the chat Alex asked in (op report with thread): it is the answer, so it may be longer. */
export const DEEP_REPORT_MAX = 5500;
const CARD_LOCKED = new Set(['Status', 'Decided By', 'Decided At', 'Slack Channel', 'Slack TS', 'Result', 'Agent']);

const key = (cfg: Pick<Config, 'engineSecret'>) => createHash('sha256').update(`agent-area-link:${cfg.engineSecret}`).digest();
export const areaLinkSig = (cfg: Pick<Config, 'engineSecret'>, agent: string, exp: number) => createHmac('sha256', key(cfg)).update(`${agent}.${exp}`).digest('base64url');
export function areaLinkUrl(cfg: Pick<Config, 'engineSecret' | 'enginePublicUrl'>, agent: string, now = Date.now()): string {
  const exp = Math.floor((now + AREA_LINK.ttlMs) / 1000);
  return `${cfg.enginePublicUrl}/agent-area?a=${encodeURIComponent(agent)}&e=${exp}&s=${areaLinkSig(cfg, agent, exp)}`;
}
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
export function areaLinkOk(cfg: Pick<Config, 'engineSecret'>, a: string | null, e: string | null, s: string | null, now = Date.now()): boolean {
  const exp = Number(e);
  if (!cfg.engineSecret || !a || agentByName(a) !== a || !Number.isInteger(exp) || !s || s.length > 100) return false;
  const nowSec = Math.floor(now / 1000);
  if (exp < nowSec || exp > nowSec + AREA_LINK.ttlMs / 1000 + 60) return false;
  return same(areaLinkSig(cfg, a, exp), s);
}

/** The lines each start carries under the link. */
export const areaLinkHowTo = (link: string) =>
  `Decisions cards, System Issues and the Activity Log: read and write them through this link, not Airtable (they are moving to Postgres): ${link}\n` +
  `curl -X POST -H 'content-type: application/json' -d '<json>' '<link>' with {"op":"list","table":"decisions"|"issues"|"activity","formula":"{Status}='Waiting'","fields":["Title"],"max":50} · {"op":"get","table":…,"id":"rec…"} · {"op":"create","table":…,"fields":{"Title":"…"}} · {"op":"update","table":…,"id":"rec…","fields":{…}}. Fields by name. A card is made as you with Status New; only Alex approves.\n` +
  `Your memory (shared with you in HQ chat): {"op":"create","table":"memory","fields":{"kind":"did"|"learned"|"decided"|"open","title":"one line","detail":"…"}}. At the end of the run: one memory line per fix or finding, then {"op":"report","summary":"3 short lines"} (it goes to your HQ chat with Alex). Deep work from HQ chat: add "thread":<the HQ thread from the item> (and "task":<HQ task #>) so the answer lands in the chat Alex asked in.`;

type At = Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>;
const byName = (t: AreaTable, fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [areaField(t, k)?.name ?? k, v]));

/** One call through the link. Pure of HTTP: returns status and body. */
export async function applyAreaLink(db: Db, at: At, agent: string, body: unknown, now = new Date()): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { ok: false, error: 'send a JSON object' } };
  const b = body as Record<string, any>;
  const own = b.op === 'report' || b.table === 'memory';
  const t = TABLES.has(String(b.table)) ? areaTable(String(b.table)) : undefined;
  if (!t && !own) return { status: 400, body: { ok: false, error: 'table must be decisions, issues, activity or memory' } };
  const calls = Number((await db.query(`SELECT count(*)::int AS n FROM agent_area_calls WHERE agent=$1 AND at > $2::timestamptz - interval '1 hour'`, [agent, now])).rows[0]?.n ?? 0);
  if (calls >= AREA_LINK.perHour) return { status: 429, body: { ok: false, error: `at most ${AREA_LINK.perHour} calls an hour` } };
  await db.query(`INSERT INTO agent_area_calls (agent, at) VALUES ($1,$2)`, [agent, now]);
  await db.query(`DELETE FROM agent_area_calls WHERE at < $1::timestamptz - interval '1 day'`, [now]).catch(() => undefined);
  if (own || !t) return memoryOp(db, agent, b, now);
  const fieldsIn = (x: unknown): Record<string, unknown> | string => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return 'fields must be an object';
    for (const k of Object.keys(x)) if (!areaField(t, k)) return `unknown field "${k}" in ${t.name}`;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [areaField(t, k)!.name, v]));
  };
  const all = t.fields.map((f) => f.id);
  try {
    switch (String(b.op)) {
      case 'list': {
        const want = Array.isArray(b.fields) && b.fields.length ? b.fields.map(String) : all;
        for (const k of want) if (!areaField(t, k)) return { status: 400, body: { ok: false, error: `unknown field "${k}" in ${t.name}` } };
        const max = Math.max(1, Math.min(AREA_LINK.maxList, Number(b.max) || 50));
        const rows = await at.list(t.id, String(b.formula ?? '') || 'TRUE()', want.map((k: string) => areaField(t, k)!.id), max);
        return { status: 200, body: { ok: true, records: rows.map((r) => ({ id: r.id, fields: byName(t, r.fields), createdTime: r.createdTime })) } };
      }
      case 'get': {
        const r = await at.get(t.id, String(b.id ?? ''), all);
        return r ? { status: 200, body: { ok: true, record: { id: r.id, fields: byName(t, r.fields), createdTime: r.createdTime } } } : { status: 404, body: { ok: false, error: 'no such record' } };
      }
      case 'create': {
        const f = fieldsIn(b.fields); if (typeof f === 'string') return { status: 400, body: { ok: false, error: f } };
        if (t.key === 'decisions') {
          for (const k of CARD_LOCKED) if (k !== 'Status' && k !== 'Agent' && f[k] !== undefined) return { status: 400, body: { ok: false, error: `"${k}" is set by the engine or by Alex, not by an agent` } };
          if (f.Status !== undefined && f.Status !== 'New') return { status: 400, body: { ok: false, error: 'a card starts as New; only Alex approves' } };
          Object.assign(f, { Agent: agent, Status: 'New' });
        }
        if (t.key === 'activity') Object.assign(f, { Agent: agent, When: f.When ?? now.toISOString() });
        const id = await at.create(t.id, f);
        return { status: 200, body: { ok: true, id } };
      }
      case 'update': {
        if (t.key === 'activity') return { status: 400, body: { ok: false, error: 'Activity Log lines are not changed, only added' } };
        const f = fieldsIn(b.fields); if (typeof f === 'string') return { status: 400, body: { ok: false, error: f } };
        const id = String(b.id ?? '');
        if (t.key === 'decisions') {
          for (const k of Object.keys(f)) if (CARD_LOCKED.has(k)) return { status: 400, body: { ok: false, error: `"${k}" is set by the engine or by Alex, not by an agent` } };
          const cur = await at.get(t.id, id, [areaField(t, 'Agent')!.id, areaField(t, 'Status')!.id]);
          if (!cur) return { status: 404, body: { ok: false, error: 'no such record' } };
          const owner = agentByName(String(cur.fields[areaField(t, 'Agent')!.id] ?? ''));
          if (owner !== agent) return { status: 403, body: { ok: false, error: 'only the agent that made a card can change it' } };
          const st = String(cur.fields[areaField(t, 'Status')!.id] ?? '');
          if (st !== 'New' && st !== 'Waiting') return { status: 409, body: { ok: false, error: `the card is ${st}: it can no longer be changed` } };
        }
        await at.update(t.id, id, f);
        // A System Issue fixed through the link is remembered by the agent that fixed it (best effort).
        if (t.key === 'issues' && (f.Status === 'Fixed' || f.Status === 'Applied')) {
          const cur = await at.get(t.id, id, [areaField(t, 'Title')!.id]).catch(() => null);
          const title = String(cur?.fields[areaField(t, 'Title')!.id] ?? '').trim() || id;
          await addMemorySafe(db, { agent, source: 'routine', kind: 'did', title: `System Issue ${String(f.Status).toLowerCase()}: ${title}`, detail: String(f.Result ?? f.Fix ?? ''), refs: { issue: id }, at: now });
        }
        return { status: 200, body: { ok: true, id } };
      }
      default: return { status: 400, body: { ok: false, error: 'op must be list, get, create or update' } };
    }
  } catch (e) {
    return { status: 400, body: { ok: false, error: String((e as Error).message ?? e).slice(0, 300) } };
  }
}

/** table "memory" (create only, as the link's agent) and op "report". */
async function memoryOp(db: Db, agent: string, b: Record<string, any>, now: Date): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (b.op === 'report') {
      // Deep work: the exact chat Alex asked in. Only this agent's own chat with a person; gone = the main chat.
      let threadId: number | undefined; let fallback = false;
      const rawThread = b.thread ?? b.thread_id;
      if (rawThread !== undefined && rawThread !== null && rawThread !== '') {
        const n = Number(rawThread);
        if (!Number.isSafeInteger(n) || n <= 0) return { status: 400, body: { ok: false, error: 'thread: the HQ thread number from your start message' } };
        const th = (await db.query(`SELECT agent, asked_by FROM hq_chat_threads WHERE id=$1`, [n])).rows[0];
        if (th && (th.agent !== agent || th.asked_by !== 'user')) return { status: 403, body: { ok: false, error: `HQ thread ${n} is not your chat with Alex: report without "thread" to post in your main chat` } };
        if (th) threadId = n; else fallback = true;
      }
      const rawTask = b.task ?? b.task_id;
      const task = rawTask !== undefined && Number.isSafeInteger(Number(rawTask)) && Number(rawTask) > 0 ? Number(rawTask) : undefined;
      const max = threadId ? DEEP_REPORT_MAX : REPORT_MAX;
      const summary = String(b.summary ?? '').replace(/\u0000/g, '').trim();
      if (summary.length < 3) return { status: 400, body: { ok: false, error: threadId ? 'summary: the answer for Alex, result first' : 'summary: about 3 short lines of what this run did' } };
      if (summary.length > max) return { status: 400, body: { ok: false, error: `summary too long (max ${max} characters)${threadId ? ': result first, short lines' : ': 3 short lines'}` } };
      const lines = summary.split('\n').map((l) => l.trim()).filter(Boolean);
      const head = threadId || fallback ? `Full check done (${task ? `HQ task #${task}, ` : ''}${etTime(now)}):` : `Run report (${etTime(now)}):`;
      const posted = await agentMessage(db, agent, `${head}\n${lines.join('\n')}`, { kind: 'update', ...(threadId ? { threadId } : {}) }, now);
      const kind = MEMORY_KINDS.includes(b.kind) ? b.kind : 'did';
      const memory = await addMemory(db, { agent, source: 'routine', kind, title: `${threadId || fallback ? 'Deep work report' : 'Run report'}: ${lines[0]}`, detail: lines.slice(1).join('\n'),
        refs: { report: true, messages: posted.map((p) => p.messageId), ...(threadId || fallback ? { thread: Number(rawThread) } : {}), ...(task ? { task_id: task } : {}) }, at: now });
      return { status: 200, body: { ok: true, posted: posted.length, memory, ...(threadId ? { thread: threadId } : {}), ...(fallback ? { thread: null, note: 'that chat no longer exists: posted in your main chat' } : {}) } };
    }
    if (b.op !== 'create') return { status: 400, body: { ok: false, error: 'memory is create-only: {"op":"create","table":"memory","fields":{…}}' } };
    const f = b.fields && typeof b.fields === 'object' && !Array.isArray(b.fields) ? b.fields as Record<string, unknown> : null;
    if (!f) return { status: 400, body: { ok: false, error: 'fields must be an object' } };
    for (const k of Object.keys(f)) if (!['kind', 'title', 'detail', 'refs'].includes(k)) return { status: 400, body: { ok: false, error: `unknown field "${k}" in memory (kind, title, detail, refs)` } };
    const id = await addMemory(db, { agent, source: 'routine', kind: f.kind as any, title: String(f.title ?? ''), detail: String(f.detail ?? ''), refs: (f.refs && typeof f.refs === 'object' && !Array.isArray(f.refs) ? f.refs : {}) as Record<string, unknown>, at: now });
    return { status: 200, body: { ok: true, id } };
  } catch (e) {
    return { status: 400, body: { ok: false, error: String((e as Error).message ?? e).slice(0, 300) } };
  }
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

export async function handleAreaLink(db: Db, cfg: Pick<Config, 'engineSecret'>, at: At | undefined, req: http.IncomingMessage, res: http.ServerResponse, url: URL, now = Date.now()): Promise<boolean> {
  if (url.pathname !== '/agent-area') return false;
  if (req.method !== 'POST') { answer(res, 405, { ok: false, error: 'POST only' }); return true; }
  const a = url.searchParams.get('a');
  if (!areaLinkOk(cfg, a, url.searchParams.get('e'), url.searchParams.get('s'), now)) { answer(res, 403, { ok: false, error: 'bad or expired link' }); return true; }
  if (!at) { answer(res, 503, { ok: false, error: 'the database is not connected on this server' }); return true; }
  const raw = await readSmall(req, AREA_LINK.bodyMax);
  if (raw === null) { answer(res, 413, { ok: false, error: 'body too large' }); return true; }
  let body: unknown; try { body = JSON.parse(raw || '{}'); } catch { answer(res, 400, { ok: false, error: 'invalid JSON' }); return true; }
  const r = await applyAreaLink(db, at, a!, body, new Date(now));
  console.log(JSON.stringify({ level: 'info', message: 'agent area link', agent: a, op: (body as any)?.op, table: (body as any)?.table, status: r.status }));
  answer(res, r.status, r.body);
  return true;
}
