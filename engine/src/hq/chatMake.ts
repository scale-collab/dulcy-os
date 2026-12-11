// HQ chat: Make (make.com), READ-ONLY (Alex 2026-12-11: "All agents need to be able to be smart": HQ chat had no Make
// connection at all, so "where do we use GPT 5?" could not be answered for Make).
//   make_scenarios   every scenario in the team with active / paused status; one scenario with its modules (blueprint);
//                    or `search` for a word or /regex/ inside every scenario blueprint (module, app, snippet)
//   make_executions  a scenario's recent runs (logs), errors first
// GET only (Authorization: Token <MAKE_API_TOKEN>), 20 s per call. Secret-named keys hidden, key-shaped values
// redacted (scrubAll / scrubDeep). No token = the tools answer "Make is not connected" (never a crash).
import type { Config } from '../config.js';
import { SCAN_MAX_HITS, fitScan, redactText, scanMatcher, scrubAll, scrubDeep, snippetAt } from './chatEngine.js';

type MakeCfg = Pick<Config, 'makeApiToken' | 'makeBaseUrl' | 'makeTeamId'>;
export const MAKE_NOT_CONNECTED = 'Make is not connected: add MAKE_API_TOKEN on the server';

let makeFetch: typeof fetch | undefined;
/** Tests: a fake fetch for the Make API. */
export function _setChatMakeFetch(f: typeof fetch | undefined): void { makeFetch = f; }

let makeSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Tests: skip the real waits. */
export function _setMakeSleep(f: ((ms: number) => Promise<void>) | undefined): void { makeSleep = f ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))); }
/** Make answers 429 when read too fast (Riley's first scan, 2026-12-11: 20 scenarios unread). Waits Retry-After (1-10 s) and tries again, up to 4 times. */
export const MAKE_RETRIES = 4;
async function makeGet(cfg: MakeCfg, path: string): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await (makeFetch ?? fetch)(`${cfg.makeBaseUrl.replace(/\/+$/, '')}${path}`, { method: 'GET', headers: { authorization: `Token ${cfg.makeApiToken}`, accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (r.status === 429 && attempt < MAKE_RETRIES) {
      const after = Number(r.headers.get('retry-after'));
      await makeSleep(Math.min(10_000, Math.max(1_000, Number.isFinite(after) && after > 0 ? after * 1000 : 1_500 * (attempt + 1))));
      continue;
    }
    if (!r.ok) throw new Error(`Make ${path.split('?')[0]}: HTTP ${r.status}${r.status === 401 || r.status === 403 ? ' (the MAKE_API_TOKEN is refused or lacks scenarios:read)' : r.status === 429 ? ' (Make rate limit, still busy after retries)' : ''}`);
    return r.json();
  }
}
const notConnected = (source: string) => ({ source, note: 'Make is not connected', data: { connected: false, message: MAKE_NOT_CONNECTED } });
/** A Make id: digits only. */
export const makeId = (v: unknown) => String(v ?? '').replace(/\D/g, '');

export const scenarioStatus = (s: any) => (s?.isPaused ? 'paused' : s?.isActive ? 'active' : 'inactive');

/** Every scenario in the team (paged, 100 a page, at most 2,000). */
async function allScenarios(cfg: MakeCfg): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const r = await makeGet(cfg, `/scenarios?teamId=${encodeURIComponent(cfg.makeTeamId)}&pg%5Blimit%5D=100&pg%5Boffset%5D=${offset}`);
    const page = Array.isArray(r?.scenarios) ? r.scenarios : [];
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

/** Every module of a blueprint, routers' routes included, in order. Pure. */
export function flatModules(flow: unknown, out: any[] = [], depth = 0): any[] {
  if (!Array.isArray(flow) || depth > 20) return out;
  for (const m of flow) {
    if (!m || typeof m !== 'object') continue;
    out.push(m);
    for (const r of Array.isArray((m as any).routes) ? (m as any).routes : []) flatModules(r?.flow, out, depth + 1);
  }
  return out;
}
const appOf = (m: any) => String(m?.module ?? '');
const labelOf = (m: any) => String(m?.metadata?.designer?.name ?? '');

export async function makeScenarios(cfg: MakeCfg, input: { scenario_id?: unknown; search?: unknown; active_only?: unknown }) {
  if (!cfg.makeApiToken) return notConnected('Make scenarios');
  if (input.scenario_id) {
    const id = makeId(input.scenario_id);
    if (!id) throw new Error('scenario_id: the Make scenario number');
    const r = await makeGet(cfg, `/scenarios/${id}/blueprint`);
    const bp = r?.response?.blueprint ?? r?.blueprint ?? {};
    const mods = flatModules(bp.flow);
    return {
      source: 'Make scenarios', note: `scenario ${id}: ${mods.length} modules`,
      data: scrubDeep({
        id, name: bp.name ?? null, scheduling: r?.response?.scheduling ?? null,
        modules: mods.slice(0, 80).map((m) => ({ id: m.id, app: appOf(m), label: labelOf(m) || undefined, parameters: m.parameters, mapper: m.mapper, filter: m.filter })),
        more_modules: Math.max(0, mods.length - 80),
      }, 0, 600),
    };
  }
  const scenarios = await allScenarios(cfg);
  if (input.search !== undefined && input.search !== null && String(input.search).trim()) {
    const match = scanMatcher(input.search);
    const activeOnly = input.active_only !== false;
    const list = scenarios.filter((s) => !activeOnly || s?.isActive === true).slice(0, 400);
    const hits: { scenario: string; id: string; status: string; module_id: unknown; app: string; label: string; where: string; snippet: string }[] = [];
    const byScenario = new Map<string, { scenario: string; id: string; status: string; hits: number }>();
    const unread: string[] = [];
    let total = 0;
    const add = (s: any, h: Omit<(typeof hits)[number], 'scenario' | 'id' | 'status'>) => {
      const id = makeId(s.id); total++;
      const g = byScenario.get(id) ?? { scenario: String(s.name ?? ''), id, status: scenarioStatus(s), hits: 0 };
      g.hits++; byScenario.set(id, g);
      if (hits.length < SCAN_MAX_HITS) hits.push({ scenario: String(s.name ?? ''), id, status: scenarioStatus(s), ...h });
    };
    // A few blueprints at a time (Make rate limits per minute; 400 scenarios at most).
    for (let i = 0; i < list.length; i += 2) { // 2 at a time: Make limits read speed
      const batch = list.slice(i, i + 2);
      const got = await Promise.all(batch.map(async (s) => {
        try { return { s, bp: (await makeGet(cfg, `/scenarios/${makeId(s.id)}/blueprint`))?.response?.blueprint ?? {} }; } catch (e) { unread.push(`${s.name} (${makeId(s.id)}): ${String((e as Error).message).slice(0, 80)}`); return null; }
      }));
      for (const g of got) {
        if (!g) continue;
        const nameHit = match.find(String(g.s.name ?? ''));
        if (nameHit) add(g.s, { module_id: null, app: '', label: '', where: 'scenario name', snippet: snippetAt(String(g.s.name), nameHit.index, nameHit.length) });
        for (const m of flatModules(g.bp.flow)) {
          const fields: [string, string][] = [['module', `${appOf(m)} ${labelOf(m)}`.trim()], ['settings', JSON.stringify(scrubAll({ parameters: m.parameters, mapper: m.mapper, filter: m.filter }))]];
          for (const [where, text] of fields) {
            const f = match.find(text);
            if (!f) continue;
            add(g.s, { module_id: m.id ?? null, app: appOf(m), label: labelOf(m), where, snippet: snippetAt(text, f.index, f.length) });
            break; // one hit per module
          }
        }
      }
    }
    const out = fitScan({
      searched_for: match.label, scope: activeOnly ? 'active scenarios only (active_only=false to include inactive ones)' : 'all scenarios',
      scenarios_scanned: list.length - unread.length, scenarios_with_hits: byScenario.size, hits_total: total, capped: total > hits.length,
      could_not_read: unread.slice(0, 20), scenarios: [...byScenario.values()].slice(0, 300), hits,
    } as { hits: typeof hits; hits_listed?: number; capped?: boolean; [k: string]: unknown });
    return { source: 'Make scenarios (inside)', note: `${total} hits in ${byScenario.size} of ${list.length} scenarios${unread.length ? `, ${unread.length} not readable` : ''}`, data: out };
  }
  const rows = scenarios.map((s) => ({ id: makeId(s.id), name: redactText(String(s.name ?? ''), 200), status: scenarioStatus(s), last_edit: s.lastEdit ?? null, apps: Array.isArray(s.usedPackages) ? s.usedPackages.slice(0, 12) : [] }));
  const counts = rows.reduce((a, r) => { a[r.status] = (a[r.status] ?? 0) + 1; return a; }, {} as Record<string, number>);
  return { source: 'Make scenarios', note: `${rows.length} scenarios (${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')})`, data: { team: cfg.makeTeamId, counts, scenarios: rows.slice(0, 300), more: Math.max(0, rows.length - 300) } };
}

/** Make log status: 1 success, 2 warning, 3 error. Pure. */
export function logStatus(v: unknown): string {
  const n = Number(v);
  return n === 1 ? 'success' : n === 2 ? 'warning' : n === 3 ? 'error' : String(v ?? 'unknown');
}
const RANK: Record<string, number> = { error: 0, warning: 1 };

export async function makeExecutions(cfg: MakeCfg, input: { scenario_id?: unknown; limit?: unknown }) {
  if (!cfg.makeApiToken) return notConnected('Make executions');
  const id = makeId(input.scenario_id);
  if (!id) throw new Error('scenario_id: the Make scenario number (make_scenarios lists them)');
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
  const r = await makeGet(cfg, `/scenarios/${id}/logs?pg%5Blimit%5D=${limit}&pg%5BsortDir%5D=desc`);
  const logs = Array.isArray(r?.scenarioLogs) ? r.scenarioLogs : Array.isArray(r?.logs) ? r.logs : [];
  const rows = logs.map((x: any) => ({
    id: x.id ?? x.imtId ?? null, status: logStatus(x.status), at: x.timestamp ?? null, type: x.type ?? null,
    duration_ms: x.duration ?? null, operations: x.operations ?? null,
    error: x.error ? (typeof x.error === 'string' ? x.error : x.error.message ?? x.error) : null,
  })).sort((a: any, b: any) => (RANK[a.status] ?? 2) - (RANK[b.status] ?? 2) || String(b.at ?? '').localeCompare(String(a.at ?? '')));
  const errors = rows.filter((x: any) => x.status === 'error').length;
  return { source: 'Make executions', note: `scenario ${id}: ${rows.length} recent runs, ${errors} errors`, data: scrubDeep({ scenario_id: id, errors, runs: rows }, 0, 600) };
}

export const MAKE_TOOLS = [
  { name: 'make_scenarios', description: 'Make (make.com) scenarios, read-only. No input: every scenario in the team with its status (active / paused / inactive) and apps. scenario_id: one scenario with its modules and settings (blueprint). search: a word or /regex/ found INSIDE every scenario blueprint (module apps, settings, mappings, prompts, models, URLs) and names, each hit with scenario, id, module id, app and a short snippet; use it for "where do we use X?" (active scenarios only unless active_only is false).', input_schema: { type: 'object', properties: { scenario_id: { type: 'string' }, search: { type: 'string', description: 'Case-insensitive words, or /regex/' }, active_only: { type: 'boolean', description: 'For search; default true' } }, additionalProperties: false } },
  { name: 'make_executions', description: 'A Make scenario\'s recent runs (read-only), errors first: status, time, duration, operations, error.', input_schema: { type: 'object', properties: { scenario_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['scenario_id'], additionalProperties: false } },
] as const;
