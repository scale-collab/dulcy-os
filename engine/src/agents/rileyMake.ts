// Make (make.com) fixes through Alex's approval card (Alex 2026-12-11: the MAKE_API_TOKEN now has write scope; the
// Make equivalent of Riley's n8n fixes). Two halves:
//   propose  (HQ chat, propose_make_change: Riley and every agent with the Make tools). The engine READS the scenario
//            (GET only), checks every change against it and makes ONE Decision card "Apply Make Change" with the exact
//            change: scenario id and name, module, old value → new value, why. Nothing changes in Make on propose.
//   apply    (✅, the existing decisions approval flow → riley.make_apply). The engine reads the blueprint again,
//            refuses when an old value no longer matches ("it changed"), saves the full previous blueprint for undo
//            (riley_make_rollbacks), makes the minimal edit and saves it with PATCH /scenarios/{id} {blueprint: "<json>"}
//            (Make API v2). Activate / deactivate a scenario are card actions too (POST /scenarios/{id}/start | /stop).
//            Dry run (reads and checks only) until riley.make_apply is in LIVE_STAGES. The result goes on the card
//            (decisions loop) and one agent_memory `did` line is written.
// Never: delete a scenario; touch a connection, credential, key, webhook or anything that looks like a secret
// (mirrors Riley's n8n refusals: SECRETISH). Undo: `riley-make-rollback <rollback id> --yes` (CLI).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import { PermanentError, RetryableError, NeedsReviewError } from '../errors.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { SECRETISH, sameValue } from './rileyN8n.js';
import { flatModules, makeId } from '../hq/chatMake.js';
import { addMemorySafe } from '../hq/agentMemory.js';
import { agentByName } from '../hq/agents.js';
import { logActivity } from '../activity.js';

export const MAKE_APPLY_STAGE = 'riley.make_apply';
export const MAKE_ACTION = 'Apply Make Change';
export const MAKE_MAX_EDITS = 10;

type MakeCfg = Pick<Config, 'makeApiToken' | 'makeBaseUrl' | 'makeTeamId'>;

/** One value inside one module: `path` starts at mapper, parameters or filter (dots; numbers index lists). Either a
 *  whole-value change {old, new}, or a text edit {find, replace} inside a long string (a prompt): `find` must occur
 *  exactly once in the live value. */
export interface MakeEdit { module: number; path: string; old?: unknown; new?: unknown; find?: string; replace?: string }
export type MakeOp = 'edit' | 'activate' | 'deactivate';
export interface MakeChange { scenarioId: string; op: MakeOp; edits: MakeEdit[] }

const ROOTS = ['mapper', 'parameters', 'filter'];
const SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;
const BAD_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
/** Make's own connection, key and webhook references (__IMTCONN__, __IMTKEY__, __IMTHOOK__…) and anything like them. */
export const MAKE_LOCKED = /IMTCONN|IMTKEY|IMTHOOK|IMTAGENT|connection|hook|credential|keychain/i;
/** Token COUNTS (max_tokens, max_completion_tokens…) are settings, not secrets. */
const TOKEN_COUNT = /^(max|min|num)[_-]?([a-z]+[_-])?tokens?$/i;
/** A key or path segment that names a secret, a connection, a key or a webhook. */
const lockedName = (k: string) => !TOKEN_COUNT.test(k) && (SECRETISH.test(k) || MAKE_LOCKED.test(k));
/** Webhook and mail-hook modules (a way in from outside): never edited by the engine. */
const LOCKED_MODULE = /^gateway:|webhook|mailhook/i;

/** A secret-looking key anywhere inside a value, or a {name: "Authorization", value} pair: never written. */
function secretIn(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object' || depth > 20) return false;
  if (typeof (v as any).name === 'string' && SECRETISH.test((v as any).name) && 'value' in (v as object)) return true;
  return Object.entries(v as object).some(([k, c]) => lockedName(k) || BAD_SEGMENTS.has(k) || secretIn(c, depth + 1));
}
const keyShaped = (v: unknown) => typeof v === 'string' && /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}/.test(v);

/** Check a proposed change (from chat or a card). Refusals say "refused:". Pure. */
export function validateMakeChange(raw: unknown): { change: MakeChange } | { error: string } {
  const r = raw as Record<string, unknown>;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { error: 'the change must be an object {scenario_id, action, changes}' };
  const scenarioId = makeId(r.scenario_id ?? r.scenarioId);
  if (!scenarioId) return { error: 'scenario_id: the Make scenario number (make_scenarios lists them)' };
  const op = String(r.action ?? r.op ?? 'edit').toLowerCase().trim();
  if (/delete|remove|clone|copy/.test(op)) return { error: 'refused: the engine never deletes (or copies) Make scenarios; edit, activate or deactivate only' };
  if (!['edit', 'activate', 'deactivate'].includes(op)) return { error: 'action must be edit, activate or deactivate' };
  const list = Array.isArray(r.changes ?? r.edits) ? (r.changes ?? r.edits) as unknown[] : [];
  if (op !== 'edit') {
    if (list.length) return { error: `${op} takes no changes: one card per kind of change` };
    return { change: { scenarioId, op: op as MakeOp, edits: [] } };
  }
  if (!list.length) return { error: 'changes: at least one {module, path, old, new}' };
  if (list.length > MAKE_MAX_EDITS) return { error: `at most ${MAKE_MAX_EDITS} changes per card: split the work` };
  const edits: MakeEdit[] = [];
  for (const [i, x] of list.entries()) {
    const e = x as Record<string, unknown>;
    const at = `change ${i + 1}`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return { error: `${at}: must be {module, path, old, new} or {module, path, find, replace}` };
    const module = Number(e.module ?? e.module_id);
    if (!Number.isInteger(module) || module < 1) return { error: `${at}: module = the module's number in the scenario (make_scenarios with scenario_id shows them)` };
    const path = String(e.path ?? '').trim();
    const segs = path.split('.');
    if (!path || segs.some((s) => !SEGMENT.test(s) || BAD_SEGMENTS.has(s))) return { error: `${at}: path like "mapper.model" or "parameters.url" (letters, numbers, dots)` };
    if (!ROOTS.includes(segs[0]) || segs.length < 2) return { error: `${at}: path starts with mapper., parameters. or filter.` };
    if (segs.some(lockedName)) return { error: `refused: ${at} (${path}) touches a connection, credential, key, webhook or secret: never changed by the engine (Manual (Alex))` };
    const text = 'find' in e || 'replace' in e;
    if (text) {
      if (typeof e.find !== 'string' || !e.find || typeof e.replace !== 'string') return { error: `${at}: find (non-empty text) and replace (text) together` };
      if (keyShaped(e.replace)) return { error: `refused: ${at} writes something that looks like a key or token` };
      edits.push({ module, path, find: e.find, replace: e.replace });
      continue;
    }
    if (!('old' in e) || !('new' in e)) return { error: `${at}: old (the value now) and new (the value after) are both needed` };
    if (secretIn(e.new) || keyShaped(e.new)) return { error: `refused: ${at} writes a key, token, password or connection: never by the engine` };
    edits.push({ module, path, old: e.old, new: e.new });
  }
  return { change: { scenarioId, op: 'edit', edits } };
}

const short = (v: unknown) => { const s = v === undefined ? 'null' : typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v); return s.length > 120 ? `${s.slice(0, 117)}…` : s; };
const appOf = (m: any) => String(m?.module ?? '');
const labelOf = (m: any) => String(m?.metadata?.designer?.name ?? '');
const moduleWords = (m: any, id: number) => `module ${id}${m ? ` (${appOf(m)}${labelOf(m) ? ` "${labelOf(m)}"` : ''})` : ''}`;

function getPath(obj: any, segs: string[]): { found: boolean; value: unknown } {
  let cur = obj;
  for (const s of segs) {
    if (cur === null || typeof cur !== 'object') return { found: false, value: undefined };
    const k = Array.isArray(cur) && /^\d+$/.test(s) ? Number(s) : s;
    if (!(k in cur)) return { found: false, value: undefined };
    cur = cur[k as any];
  }
  return { found: true, value: cur };
}
function setPath(obj: any, segs: string[], value: unknown): boolean {
  let cur = obj;
  for (const s of segs.slice(0, -1)) {
    const k = Array.isArray(cur) && /^\d+$/.test(s) ? Number(s) : s;
    if (cur[k as any] === null || typeof cur[k as any] !== 'object') return false;
    cur = cur[k as any];
  }
  const last = segs[segs.length - 1];
  cur[Array.isArray(cur) && /^\d+$/.test(last) ? Number(last) : last] = value;
  return true;
}
const occurrences = (text: string, find: string) => text.split(find).length - 1;

export interface MakePlan { next: any; mismatches: string[]; refused: string[]; invalid: string[]; lines: string[] }

/** The edits applied on a copy of the blueprint, with what does not match. The input is never changed. Pure. */
export function planMakeEdits(blueprint: any, change: MakeChange): MakePlan {
  const next = JSON.parse(JSON.stringify(blueprint ?? {}));
  const out: MakePlan = { next, mismatches: [], refused: [], invalid: [], lines: [] };
  const mods = flatModules(next.flow);
  for (const e of change.edits) {
    const m = mods.find((x) => Number(x?.id) === e.module);
    if (!m) { out.invalid.push(`${moduleWords(null, e.module)} is not in the scenario`); continue; }
    if (LOCKED_MODULE.test(appOf(m))) { out.refused.push(`${moduleWords(m, e.module)} is a webhook / gateway module: never changed by the engine`); continue; }
    const segs = e.path.split('.');
    const now = getPath(m, segs);
    let nextValue: unknown; let oldShown: unknown;
    if (e.find !== undefined) {
      if (typeof now.value !== 'string') { out.mismatches.push(`${moduleWords(m, e.module)} ${e.path} is not text now`); continue; }
      const n = occurrences(now.value, e.find);
      if (n !== 1) { out.mismatches.push(`${moduleWords(m, e.module)} ${e.path}: ${short(e.find)} is found ${n} times now (needs exactly once)`); continue; }
      nextValue = now.value.replace(e.find, e.replace!);
      oldShown = e.find;
    } else {
      const current = now.found ? now.value : null;
      const expected = e.old === undefined ? null : e.old;
      if (!sameValue(current, expected)) { out.mismatches.push(`${moduleWords(m, e.module)} ${e.path} is now ${short(current)}, the card says ${short(expected)}`); continue; }
      nextValue = e.new; oldShown = current;
    }
    if (secretIn(now.value)) { out.refused.push(`${moduleWords(m, e.module)} ${e.path} holds a key or login: never changed by the engine`); continue; }
    if (!setPath(m, segs, nextValue)) { out.invalid.push(`${moduleWords(m, e.module)} ${e.path}: its parent does not exist`); continue; }
    out.lines.push(e.find !== undefined
      ? `${moduleWords(m, e.module)}: in ${e.path}, ${short(oldShown)} → ${short(e.replace)}`
      : `${moduleWords(m, e.module)}: ${e.path} ${short(oldShown)} → ${short(nextValue)}`);
  }
  return out;
}

/** Are the card's edits in this blueprint now? 'applied' = every new value is there. Pure. */
export function makeEditState(blueprint: any, change: MakeChange): 'applied' | 'not_applied' | 'mixed' {
  const mods = flatModules(blueprint?.flow);
  const states = change.edits.map((e) => {
    const m = mods.find((x) => Number(x?.id) === e.module);
    const v = m ? getPath(m, e.path.split('.')).value : undefined;
    if (e.find !== undefined) return typeof v === 'string' && v.includes(e.replace!) && (e.replace!.includes(e.find) || !v.includes(e.find));
    return sameValue(v ?? null, e.new ?? null);
  });
  return states.every(Boolean) ? 'applied' : states.some(Boolean) ? 'mixed' : 'not_applied';
}

// ---------- the Make API (v2) ----------
let makeFetch: typeof fetch | undefined;
/** Tests: a fake fetch for the Make API. */
export function _setRileyMakeFetch(f: typeof fetch | undefined): void { makeFetch = f; }

export function makeClient(cfg: MakeCfg) {
  const base = cfg.makeBaseUrl.replace(/\/+$/, '');
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    let r: Response;
    try {
      r = await (makeFetch ?? fetch)(`${base}${path}`, {
        method, headers: { authorization: `Token ${cfg.makeApiToken}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
      });
    } catch { throw new RetryableError(`Make ${method} ${path.split('?')[0]}: network error or timeout (outcome unknown)`); }
    const text = await r.text();
    if (r.status === 429 || r.status >= 500) throw new RetryableError(`Make ${method} ${path.split('?')[0]}: HTTP ${r.status}`);
    if (!r.ok) throw new PermanentError(`Make refused ${method} ${path.split('?')[0]}: HTTP ${r.status}${r.status === 401 || r.status === 403 ? ' (the MAKE_API_TOKEN is refused or lacks scenarios:write)' : ''} ${text.replace(/\s+/g, ' ').slice(0, 200)}`.trim());
    try { return text ? JSON.parse(text) : {}; } catch { return {}; }
  };
  return {
    /** The scenario's name and on/off state. */
    async scenario(id: string): Promise<{ id: string; name: string; isActive: boolean; isPaused: boolean }> {
      const j = await call('GET', `/scenarios/${id}`);
      const s = j?.scenario ?? j ?? {};
      return { id, name: String(s.name ?? ''), isActive: s.isActive === true, isPaused: s.isPaused === true };
    },
    /** The scenario's blueprint (its modules) as Make stores it. */
    async blueprint(id: string): Promise<any> {
      const j = await call('GET', `/scenarios/${id}/blueprint`);
      return j?.response?.blueprint ?? j?.blueprint ?? null;
    },
    /** Save a whole blueprint: PATCH /scenarios/{id} with the blueprint as a JSON string (Make API v2). */
    async saveBlueprint(id: string, blueprint: unknown): Promise<void> { await call('PATCH', `/scenarios/${id}`, { blueprint: JSON.stringify(blueprint) }); },
    async start(id: string): Promise<void> { await call('POST', `/scenarios/${id}/start`); },
    async stop(id: string): Promise<void> { await call('POST', `/scenarios/${id}/stop`); },
  };
}

// ---------- propose (chat) ----------
export interface MakeCardInput { agent: string; title: string; why: string; client?: string; by?: string; change: MakeChange; scenarioName: string; wasActive: boolean; lines: string[] }

/** What the card says will happen, one line per change. Pure. */
export function makeFixLines(c: Pick<MakeCardInput, 'change' | 'scenarioName' | 'lines'>): string {
  const sc = `"${c.scenarioName || 'scenario'}" (${c.change.scenarioId})`;
  if (c.change.op === 'activate') return `On ✅ the engine switches Make scenario ${sc} ON (activate). Nothing inside it changes.`;
  if (c.change.op === 'deactivate') return `On ✅ the engine switches Make scenario ${sc} OFF (deactivate). Nothing inside it changes; it is not deleted.`;
  return `On ✅ the engine makes exactly these ${c.lines.length} change${c.lines.length === 1 ? '' : 's'} in Make scenario ${sc} (all or nothing; refused if a value changed since):\n${c.lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;
}

/** The Decisions row for a Make card. Pure. */
export function makeCardFields(p: MakeCardInput, live: boolean): Record<string, unknown> {
  const state = p.wasActive ? 'active' : 'off';
  return {
    [DF.title]: p.title.slice(0, 200), [DF.agent]: p.agent, [DF.status]: 'New', [DF.client]: p.client || 'Dulcy (systems)',
    [DF.issue]: p.why.slice(0, 2000),
    [DF.checked]: `Read live from Make just now (read only): scenario "${p.scenarioName}" (${p.change.scenarioId}) is ${state}${p.change.op === 'edit' ? '; every old value on this card matches it' : ''}.${live ? '' : ` Switch: ${MAKE_APPLY_STAGE} is not in LIVE_STAGES, so ✅ would only check it again and change nothing.`}`.slice(0, 2000),
    [DF.fix]: makeFixLines(p).slice(0, 5000),
    [DF.details]: 'The engine saves the full previous blueprint before saving the new one. Undo: docker compose exec engine node dist/src/cli.js riley-make-rollback <rollback id from the result> --yes. Never touched: connections, keys, webhooks; scenarios are never deleted.',
    [DF.action]: MAKE_ACTION,
    [DF.actionInput]: JSON.stringify({ scenario_id: p.change.scenarioId, action: p.change.op, changes: p.change.edits, scenario_name: p.scenarioName, agent: p.agent, ...(p.by ? { by: p.by } : {}) }),
  };
}

/** Is the ✅ real (riley.make_apply in LIVE_STAGES, or DRY_RUN=false)? */
export const makeApplyLive = (cfg: Pick<Config, 'dryRun' | 'liveStages'>) => !(cfg.dryRun && !cfg.liveStages.includes(MAKE_APPLY_STAGE));

/**
 * The chat tool: read the scenario (GET only), check the change against it, make ONE card. Throws a plain message
 * (shown to the agent) when the change is refused or no longer matches; nothing is created then.
 */
export async function proposeMakeChange(cfg: MakeCfg & Pick<Config, 'dryRun' | 'liveStages'>, at: { create: (t: string, f: Record<string, unknown>) => Promise<string> }, input: any, who: { agent: string; by?: string }): Promise<{ rec: string; lines: string[]; scenarioName: string }> {
  if (!cfg.makeApiToken) throw new Error('Make is not connected: add MAKE_API_TOKEN on the server');
  const title = String(input?.title ?? '').trim(); const why = String(input?.why ?? '').trim();
  if (title.length < 5 || why.length < 5) throw new Error('title and why: one line each, in plain words');
  const v = validateMakeChange(input);
  if ('error' in v) throw new Error(v.error);
  const change = v.change;
  const make = makeClient(cfg);
  const sc = await make.scenario(change.scenarioId);
  let lines: string[] = [];
  if (change.op === 'edit') {
    const bp = await make.blueprint(change.scenarioId);
    if (!bp) throw new Error(`scenario ${change.scenarioId}: no blueprint came back from Make`);
    const plan = planMakeEdits(bp, change);
    if (plan.refused.length) throw new Error(`refused: ${plan.refused.join('; ')}`);
    if (plan.invalid.length) throw new Error(plan.invalid.join('; '));
    if (plan.mismatches.length) throw new Error(`does not match Make now (read it again with make_scenarios scenario_id): ${plan.mismatches.join('; ')}`);
    lines = plan.lines;
  } else if (change.op === 'activate' && sc.isActive) throw new Error(`"${sc.name}" (${change.scenarioId}) is already active: nothing to do`);
  else if (change.op === 'deactivate' && !sc.isActive) throw new Error(`"${sc.name}" (${change.scenarioId}) is already off: nothing to do`);
  const rec = await at.create(DECISIONS, makeCardFields({ agent: who.agent, title, why, client: String(input?.client ?? '').trim() || undefined, by: who.by, change, scenarioName: sc.name, wasActive: sc.isActive, lines }, makeApplyLive(cfg)));
  return { rec, lines, scenarioName: sc.name };
}

export const PROPOSE_MAKE_TOOL = {
  name: 'propose_make_change',
  description: "Make ONE Decision card that, on Alex's ✅, changes a Make (make.com) scenario: edit values inside its modules (old → new, or find → replace inside a long text such as a prompt or model name), or switch the scenario on (activate) or off (deactivate). The engine reads the scenario first and refuses if an old value does not match; nothing changes until Alex approves. Look the scenario up first (make_scenarios with scenario_id shows module numbers, mapper and parameters). Never: delete a scenario, connections, keys, webhooks.",
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'What the card does, one line, e.g. "Make 4512345: Reply Agent model gpt-5 → gpt-5.6-luna"' },
      why: { type: 'string', description: 'Why, with what you found (one short paragraph)' },
      client: { type: 'string', description: 'Client name (optional)' },
      scenario_id: { type: 'string', description: 'The Make scenario number' },
      action: { type: 'string', enum: ['edit', 'activate', 'deactivate'], description: 'Default edit' },
      changes: {
        type: 'array', description: `edit only: up to ${MAKE_MAX_EDITS}, all applied or none`,
        items: {
          type: 'object',
          properties: {
            module: { type: 'integer', description: 'The module number in the scenario' },
            path: { type: 'string', description: 'Inside the module, starting with mapper., parameters. or filter. (e.g. mapper.model, mapper.messages.0.content)' },
            old: { description: 'The value there now (exactly as make_scenarios shows it)' },
            new: { description: 'The value after' },
            find: { type: 'string', description: 'Text edit: the exact text to replace (must occur once in the value now)' },
            replace: { type: 'string', description: 'Text edit: what it becomes' },
          },
          required: ['module', 'path'], additionalProperties: false,
        },
      },
    },
    required: ['title', 'why', 'scenario_id'], additionalProperties: false,
  },
} as const;

// ---------- apply (✅) ----------
const rollbackLine = (id: number) => `Undo: docker compose exec engine node dist/src/cli.js riley-make-rollback ${id} --yes`;

export const makeApplyStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  const v = validateMakeChange(ctx.job.input);
  if ('error' in v) throw new PermanentError(`Make change not applied: ${v.error}. Nothing changed in Make.`);
  const change = v.change;
  if (!cfg.makeApiToken) throw new PermanentError('Make change not applied: no MAKE_API_TOKEN on the server. Nothing changed in Make.');
  const make = makeClient(cfg);
  const cardAgent = agentByName(String((ctx.job.input as any)?.agent ?? '')) ?? 'Riley';

  // 1. Read and check. A dry run stops here (reads only).
  const check = async () => {
    const sc = await make.scenario(change.scenarioId);
    if (change.op !== 'edit') return { sc, bp: null as any, plan: null as MakePlan | null };
    const bp = await make.blueprint(change.scenarioId);
    if (!bp) throw new PermanentError(`Make change not applied: scenario ${change.scenarioId} returned no blueprint. Nothing changed.`);
    return { sc, bp, plan: planMakeEdits(bp, change) };
  };
  const problem = (sc: { name: string }, plan: MakePlan | null): string | null => {
    if (!plan) return null;
    if (plan.refused.length) return `Make change refused: ${plan.refused.join('; ')}. The engine never changes connections, keys, webhooks or secrets. Nothing changed.`;
    if (plan.invalid.length) return `Make change not applied: ${plan.invalid.join('; ')}. Nothing changed.`;
    if (plan.mismatches.length) return `Make change not applied, it changed: "${sc.name}" is not what the card was made from (${plan.mismatches.join('; ')}). Nothing changed; Riley reads it again and makes a new card.`;
    return null;
  };
  const opWords = (name: string) => change.op === 'activate' ? `switch "${name}" (${change.scenarioId}) ON` : change.op === 'deactivate' ? `switch "${name}" (${change.scenarioId}) OFF` : '';
  if (ctx.dryRun) {
    const { sc, plan } = await check();
    const p = problem(sc, plan);
    if (p) throw new PermanentError(p);
    if (change.op === 'activate' && sc.isActive) return { message: `"${sc.name}" (${change.scenarioId}) is already active: nothing to do (dry run).` };
    if (change.op === 'deactivate' && !sc.isActive) return { message: `"${sc.name}" (${change.scenarioId}) is already off: nothing to do (dry run).` };
    const what = change.op === 'edit' ? `${plan!.lines.length} change(s) in "${sc.name}" (${change.scenarioId}): ${plan!.lines.join('; ')}` : opWords(sc.name);
    return { message: `Dry run (add ${MAKE_APPLY_STAGE} to LIVE_STAGES): checked against Make, nothing changed. Would ${change.op === 'edit' ? 'make ' : ''}${what}.`, dryRun: true };
  }

  // 2. Check once and keep the full previous blueprint (a retry after the save must not see its own change as a mismatch).
  const saved = await ctx.step('make:check', async () => {
    const { sc, bp, plan } = await check();
    const p = problem(sc, plan);
    if (p) return { problem: p };
    if (change.op === 'activate' && sc.isActive) return { nothing: `"${sc.name}" (${change.scenarioId}) is already active: nothing to do.` };
    if (change.op === 'deactivate' && !sc.isActive) return { nothing: `"${sc.name}" (${change.scenarioId}) is already off: nothing to do.` };
    const row = (await ctx.db.query(
      `INSERT INTO riley_make_rollbacks (decision_id, scenario_id, scenario_name, job_id, op, previous, change, was_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.job.record_id, change.scenarioId, sc.name, ctx.job.id, change.op, JSON.stringify(bp ?? {}), JSON.stringify(change), sc.isActive])).rows[0];
    return { rollbackId: Number(row.id), name: sc.name, active: sc.isActive, lines: plan?.lines ?? [] };
  });
  if (saved.problem) throw new PermanentError(saved.problem);
  if (saved.nothing) return { message: saved.nothing };
  const rollbackId = saved.rollbackId!;

  // 3. The minimal edit on the saved blueprint, saved with PATCH (receipt first: an unclear save is checked against
  //    Make, never blindly repeated); or the start / stop.
  if (change.op === 'edit') {
    const prev = (await ctx.db.query('SELECT previous FROM riley_make_rollbacks WHERE id=$1', [rollbackId])).rows[0].previous;
    await ctx.paid({
      callKey: `make:${change.scenarioId}:${rollbackId}`, provider: 'make', units: 0,
      run: async () => { await make.saveBlueprint(change.scenarioId, planMakeEdits(prev, change).next); return { ok: true }; },
      dryRunResult: () => ({ ok: false }),
      reconcile: async () => {
        const s = makeEditState(await make.blueprint(change.scenarioId), change);
        if (s === 'applied') return { ok: true };
        if (s === 'not_applied') return null;
        throw new NeedsReviewError(`Make scenario ${change.scenarioId} is half-changed after an unclear save; check it (rollback #${rollbackId})`);
      },
    });
  } else {
    await ctx.paid({
      callKey: `make:${change.op}:${change.scenarioId}:${rollbackId}`, provider: 'make', units: 0,
      run: async () => { if (change.op === 'activate') await make.start(change.scenarioId); else await make.stop(change.scenarioId); return { ok: true }; },
      dryRunResult: () => ({ ok: false }),
      reconcile: async () => ((await make.scenario(change.scenarioId)).isActive === (change.op === 'activate') ? { ok: true } : null),
    });
  }
  await ctx.db.query('UPDATE riley_make_rollbacks SET applied_at=COALESCE(applied_at, now()) WHERE id=$1', [rollbackId]);

  // 4. Result (the decisions loop writes it on the card), memory, activity log.
  const what = change.op === 'edit' ? `${saved.lines!.length} change(s) in "${saved.name}" (${change.scenarioId}): ${saved.lines!.join('; ')}` : opWords(saved.name!);
  const message = `Applied on Alex's ✅ through the Make API: ${what}.${change.op === 'edit' ? (saved.active ? ' The scenario stays active.' : ' The scenario was off; left off.') : ''} Previous version saved (rollback #${rollbackId}). ${rollbackLine(rollbackId)}`;
  await addMemorySafe(ctx.db, { agent: cardAgent, source: 'engine', kind: 'did', title: `Changed Make scenario "${saved.name}" (${change.scenarioId}) on Alex's ✅`, detail: `${what}. ${rollbackLine(rollbackId)}`, refs: { decision: ctx.job.record_id, scenario: change.scenarioId, rollback: rollbackId } });
  await logActivity(cfg, { event: `Riley changed Make: ${saved.name}`, type: 'Step done', agent: 'Riley', details: `${what}\n${rollbackLine(rollbackId)}`, jobId: ctx.job.id }).catch(() => undefined);
  return { message, rollbackId };
};

/**
 * Put a scenario back as it was before an engine-applied Make change (CLI riley-make-rollback). Without `yes` it only
 * says what it would do. An edit is undone only while the card's new values are still there (a later edit by hand
 * would be lost), unless `force`. Activate / deactivate are undone by the opposite switch.
 */
export async function rollbackMakeChange(db: Db, cfg: MakeCfg, id: number, opts: { yes?: boolean; force?: boolean } = {}): Promise<string> {
  const row = (await db.query('SELECT * FROM riley_make_rollbacks WHERE id=$1', [id])).rows[0];
  if (!row) return `No Make rollback #${id}.`;
  if (!row.applied_at) return `Rollback #${id}: the change was never applied; nothing to undo.`;
  if (row.rolled_back_at) return `Rollback #${id} was already undone (${new Date(row.rolled_back_at).toISOString()}).`;
  if (!cfg.makeApiToken) return 'No MAKE_API_TOKEN on the server.';
  const make = makeClient(cfg);
  const change = row.change as MakeChange;
  const name = `"${row.scenario_name}" (${row.scenario_id})`;
  if (row.op === 'edit') {
    const state = makeEditState(await make.blueprint(row.scenario_id), change);
    if (state !== 'applied' && !opts.force) return `Not undone: ${name} was changed again after the fix (${state}); undoing would lose that too. Add --force to put the saved version back anyway.`;
    if (!opts.yes) return `Would put back the saved blueprint of ${name} (before ${new Date(row.applied_at).toISOString()}). Add --yes to do it.`;
    await make.saveBlueprint(row.scenario_id, row.previous);
  } else {
    const back = row.op === 'activate' ? 'off' : 'on';
    if (!opts.yes) return `Would switch ${name} ${back} again. Add --yes to do it.`;
    if (row.op === 'activate') await make.stop(row.scenario_id); else await make.start(row.scenario_id);
  }
  await db.query('UPDATE riley_make_rollbacks SET rolled_back_at=now() WHERE id=$1', [id]);
  return `Undone: ${name} is back as it was before rollback #${id}.`;
}
