// HQ chat: Riley (and Ada) can read the engine itself, READ-ONLY (Alex 2026-11-30: "Riley should have access to the
// engine. I need to be able to ask any question about anything, anywhere, anytime, and it knows the answer.").
//   engine_job       one job: kind, status, input, result, error, its steps and its log lines
//   engine_errors    failed / needs-review jobs of the last N hours, grouped by kind, newest error of each
//   engine_queue     what is queued / running now, stuck leases, the oldest waiting job
//   engine_logs      the engine's own log (events table): level, message, job, time; search words
//   engine_deploy    the commit this engine runs, main's commit, how far behind, the deploy check's last problem
//   engine_sql       one SELECT on an allowlist of engine tables (owner only): READ ONLY transaction, 5 s, ≤ 50 rows
//   n8n_executions / n8n_workflows   n8n's own runs and workflows (GET only, needs N8N_API_KEY)
//   n8n_scan         search INSIDE every n8n workflow (node names, types, parameters) for a word or /regex/ (GET only;
//                    Alex 2026-12-11: name search missed the 9 workflows calling gpt-5 whose names don't say GPT)
//   chat_search      every agent's chat history (owner only): words in any message
// Nothing here writes. Secrets never leave: secret tables are not readable, secret-named keys and columns are
// hidden, key-shaped values are redacted (scrubDeep). Members never see Ledger / Sienna jobs, money tables or chats.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { SECRET_FIELD } from './chatLookup.js';

const OWNER_KINDS = ['ledger.', 'sienna.'];
/** AI usage counts (ai_usage, chat usage): numbers, not secrets, so "token" in the name does not hide them (Alex 2026-12-10). */
const COUNT_COL = /^(input|output|cache_read|cache_write|cache_read_input|cache_creation_input)_tokens$/i;
/** Is this column or key hidden from the agent? Pure. */
export const hiddenCol = (k: string) => SECRET_FIELD.test(k) && !COUNT_COL.test(k);
const ownerKind = (k: unknown) => OWNER_KINDS.some((p) => String(k ?? '').startsWith(p));

// ---------- scrubbing ----------
const KEYISH: [RegExp, string][] = [
  [/\bbearer\s+[^\s"',}]+/gi, 'Bearer [redacted]'],
  [/((?:api[_-]?key|apikey|key|token|secret|password|passwd|pwd|authorization|access_token|refresh_token|client_secret)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[redacted]'],
  [/\bpat[A-Za-z0-9]{14}\.[A-Za-z0-9]{20,}\b/g, '[redacted]'],
  [/\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9_-]{16,}\b/g, '[redacted]'],
  [/\b\d{1,6}\|[A-Za-z0-9]{30,}\b/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '[redacted]'],
  [/\bya29\.[A-Za-z0-9_-]{20,}\b/g, '[redacted]'],
  [/\b1\/\/[A-Za-z0-9_-]{20,}\b/g, '[redacted]'],
  [/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1[redacted]@'],
];
/** Key-shaped values hidden in a text. Pure. */
export function redactText(s: string, max = 800): string {
  let t = String(s ?? '');
  for (const [re, to] of KEYISH) t = t.replace(re, to);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
/** Any value with secret-named keys hidden, strings redacted and cut, arrays and depth bounded. Pure. */
export function scrubDeep(v: unknown, depth = 0, max = 800): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return redactText(v, max);
  if (typeof v !== 'object') return v;
  if (depth >= 5) return '…';
  if (Array.isArray(v)) return [...v.slice(0, 20).map((x) => scrubDeep(x, depth + 1, max)), ...(v.length > 20 ? [`…${v.length - 20} more`] : [])];
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 60)) out[k] = hiddenCol(k) ? '[hidden]' : scrubDeep(x, depth + 1, max);
  return out;
}

interface Who { owner: boolean }
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export async function engineJob(db: Db, who: Who, input: { id?: unknown }) {
  const id = Math.trunc(Number(input.id));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('id: the engine job number');
  const j = (await db.query(`SELECT id, kind, record_id, client_id, input, status, attempts, max_attempts, run_after, error, result, dry_run, created_at, updated_at, lease_until FROM jobs WHERE id=$1`, [id])).rows[0];
  if (!j || (!who.owner && ownerKind(j.kind))) throw new Error(`no engine job ${id}`);
  const [steps, events] = await Promise.all([
    db.query(`SELECT step_key, status, error, attempts, started_at, finished_at, left(output::text, 600) AS output FROM steps WHERE job_id=$1 ORDER BY started_at LIMIT 40`, [id]),
    db.query(`SELECT level, message, left(data::text, 400) AS data, created_at FROM events WHERE job_id=$1 ORDER BY id DESC LIMIT 30`, [id]),
  ]);
  return {
    source: 'Engine jobs', note: `job ${id} ${j.status}`,
    data: scrubDeep({
      id: Number(j.id), kind: j.kind, status: j.status, record_id: j.record_id, client_record: j.client_id, dry_run: j.dry_run, attempts: `${j.attempts}/${j.max_attempts}`,
      created: iso(j.created_at), updated: iso(j.updated_at), run_after: iso(j.run_after), lease_until: iso(j.lease_until),
      error: j.error, input: j.input, result: j.result,
      steps: steps.rows.map((s) => ({ step: s.step_key, status: s.status, error: s.error, attempts: s.attempts, started: iso(s.started_at), finished: iso(s.finished_at), output: s.output })),
      log: events.rows.map((e) => ({ at: iso(e.created_at), level: e.level, message: e.message, data: e.data })),
    }),
  };
}

export async function engineErrors(db: Db, who: Who, input: { hours?: unknown; kind?: unknown }) {
  const hours = Math.min(24 * 14, Math.max(1, Number(input.hours) || 24));
  const kind = input.kind ? `${String(input.kind).replace(/[%_]/g, '')}%` : null;
  const r = await db.query(`SELECT kind, status, count(*)::int AS n, max(updated_at) AS last,
      (array_agg(id ORDER BY updated_at DESC))[1] AS last_id, (array_agg(left(COALESCE(error, result->>'message', ''), 400) ORDER BY updated_at DESC))[1] AS last_error
    FROM jobs WHERE status IN ('failed','needs_review') AND updated_at > now() - make_interval(hours => $1) AND ($2::text IS NULL OR kind LIKE $2)
    GROUP BY kind, status ORDER BY max(updated_at) DESC LIMIT 40`, [hours, kind]);
  const rows = r.rows.filter((x) => who.owner || !ownerKind(x.kind));
  return {
    source: 'Engine jobs', note: `${rows.reduce((a, x) => a + x.n, 0)} failed / needs review in ${hours} h`,
    data: scrubDeep({ hours, groups: rows.map((x) => ({ kind: x.kind, status: x.status, count: x.n, last: iso(x.last), last_job: Number(x.last_id), last_error: x.last_error })) }),
  };
}

export async function engineQueue(db: Db, who: Who) {
  const [byKind, stuck, oldest] = await Promise.all([
    db.query(`SELECT kind, status, count(*)::int AS n FROM jobs WHERE status IN ('queued','running') GROUP BY kind, status ORDER BY n DESC LIMIT 40`),
    db.query(`SELECT id, kind, lease_until, updated_at FROM jobs WHERE status='running' AND lease_until < now() ORDER BY lease_until LIMIT 10`),
    db.query(`SELECT id, kind, run_after, created_at FROM jobs WHERE status='queued' AND run_after <= now() ORDER BY run_after LIMIT 1`),
  ]);
  const ok = (k: unknown) => who.owner || !ownerKind(k);
  const o = oldest.rows.find((x) => ok(x.kind));
  return {
    source: 'Engine queue', note: `${byKind.rows.filter((x) => ok(x.kind)).reduce((a, x) => a + x.n, 0)} queued or running`,
    data: {
      now: byKind.rows.filter((x) => ok(x.kind)).map((x) => ({ kind: x.kind, status: x.status, count: x.n })),
      stuck_running: stuck.rows.filter((x) => ok(x.kind)).map((x) => ({ id: Number(x.id), kind: x.kind, lease_ended: iso(x.lease_until), last_update: iso(x.updated_at) })),
      oldest_waiting: o ? { id: Number(o.id), kind: o.kind, due_since: iso(o.run_after) } : null,
    },
  };
}

export async function engineLogs(db: Db, who: Who, input: { level?: unknown; hours?: unknown; search?: unknown; job_id?: unknown; limit?: unknown }) {
  const hours = Math.min(24 * 7, Math.max(1, Number(input.hours) || 24));
  const level = ['info', 'warn', 'error'].includes(String(input.level)) ? String(input.level) : null;
  const words = String(input.search ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 4).map((w) => `%${w.replace(/[%_\\]/g, '')}%`);
  const jobId = Number(input.job_id) > 0 ? Math.trunc(Number(input.job_id)) : null;
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 25));
  const r = await db.query(`SELECT e.id, e.level, e.message, left(e.data::text, 400) AS data, e.created_at, e.job_id, j.kind FROM events e LEFT JOIN jobs j ON j.id=e.job_id
    WHERE e.created_at > now() - make_interval(hours => $1) AND ($2::text IS NULL OR e.level=$2) AND ($3::bigint IS NULL OR e.job_id=$3)
      AND (cardinality($4::text[]) = 0 OR (SELECT bool_and(lower(e.message || ' ' || COALESCE(e.data::text,'')) LIKE w) FROM unnest($4::text[]) w))
    ORDER BY e.id DESC LIMIT $5`, [hours, level, jobId, words, limit]);
  const rows = r.rows.filter((x) => who.owner || !ownerKind(x.kind));
  return { source: 'Engine log', note: `${rows.length} log lines`, data: scrubDeep(rows.map((x) => ({ at: iso(x.created_at), level: x.level, job: x.job_id ? Number(x.job_id) : null, kind: x.kind, message: x.message, data: x.data }))) };
}

export async function engineDeploy(db: Db, cfg: Pick<Config, 'engineCommit'>) {
  const s = (await db.query(`SELECT running, main_sha, ahead_by, waiting, status, problem, updated_at FROM hq_deploy_state WHERE id=1`).catch(() => ({ rows: [] as any[] }))).rows[0];
  return {
    source: 'Engine deploy state', note: s?.waiting ? `${s.ahead_by} commit(s) waiting to deploy` : 'deploy state',
    data: { running_commit: cfg.engineCommit || 'UNKNOWN (ENGINE_COMMIT not set)', main_commit: s?.main_sha ?? null, commits_waiting: s?.ahead_by ?? null, deploy_needed: s?.waiting ?? null, check_status: s?.status ?? null, last_problem: s?.problem ?? null, checked: iso(s?.updated_at) },
  };
}

// ---------- read-only SQL ----------
/** Never readable: logins, sessions, secrets, tokens, push keys, portal codes, bank links. */
export const SQL_BLOCKED = ['hq_users', 'hq_sessions', 'hq_login_attempts', 'hook_secrets', 'oauth_tokens', 'hq_plaid_items', 'hq_portal_tokens', 'hq_portal_resets', 'hq_portal_codes',
  'hq_push_keys', 'hq_push_subscriptions', 'hq_gmail', 'hq_voice_greetings', 'hq_urgent_audio', 'hq_chat_files'];
const SQL_KEYWORDS = /\b(insert|update|delete|merge|drop|alter|create|grant|revoke|truncate|copy|vacuum|analyze|cluster|reindex|call|do|execute|prepare|deallocate|lock|set|reset|listen|notify|unlisten|load|refresh|comment|security|checkpoint|discard|into)\b/i;
const SQL_FUNCS = /\bpg_\w+|information_schema|current_setting|set_config|\blo_\w+|dblink|txid_\w+|\bversion\s*\(|inet_\w+|query_to_xml|xpath/i;

/** The tables a SELECT may read: every engine table except the blocked ones. */
export async function sqlTables(db: Db): Promise<string[]> {
  const r = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`);
  return r.rows.map((x) => String(x.table_name)).filter((t) => !SQL_BLOCKED.includes(t));
}

/** Checks one SELECT. Returns the reason it is refused, or null. Pure. */
export function sqlRefusal(q: string, allowed: string[]): string | null {
  const sql = String(q ?? '').trim().replace(/;\s*$/, '');
  if (!sql) return 'empty query';
  if (sql.length > 4000) return 'query too long (4,000 characters at most)';
  if (!/^(select|with)\b/i.test(sql)) return 'only SELECT (or WITH … SELECT) is allowed';
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''");
  if (bare.includes(';')) return 'one statement only';
  if (/--|\/\*/.test(bare)) return 'no comments';
  if (SQL_KEYWORDS.test(bare)) return `not allowed: ${SQL_KEYWORDS.exec(bare)![1].toUpperCase()}`;
  if (SQL_FUNCS.test(bare)) return 'system tables and functions are not allowed';
  const words = new Set((bare.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []));
  const blocked = SQL_BLOCKED.find((t) => words.has(t));
  if (blocked) return `${blocked} is never readable (secrets / logins)`;
  const ctes = new Set([...bare.matchAll(/(?:with|,)\s*([a-z_][a-z0-9_]*)\s+as\s*\(/gi)].map((m) => m[1].toLowerCase()));
  for (const m of bare.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_.]*)/gi)) {
    const t = m[1].toLowerCase().replace(/^public\./, '');
    if (t.includes('.')) return `not allowed: ${t}`;
    if (!ctes.has(t) && !allowed.includes(t)) return `unknown table ${t}`;
  }
  return null;
}

export async function engineSql(db: Db, who: Who, input: { query?: unknown; limit?: unknown }) {
  if (!who.owner) throw new Error('engine_sql is for the owner only');
  const allowed = await sqlTables(db);
  const q = String(input.query ?? '').trim().replace(/;\s*$/, '');
  const why = sqlRefusal(q, allowed);
  if (why) throw new Error(`${why}. Readable tables: ${allowed.join(', ')}`);
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
  const c = await db.connect();
  try {
    await c.query('BEGIN READ ONLY');
    await c.query(`SET LOCAL statement_timeout = '5s'`);
    const r = await c.query(`SELECT * FROM (${q}) AS q LIMIT ${limit + 1}`);
    const cols = r.fields.map((f) => f.name);
    const rows = r.rows.slice(0, limit).map((row) => Object.fromEntries(cols.map((k) => [k, hiddenCol(k) ? '[hidden]' : scrubDeep(row[k], 1, 400)])));
    let out = rows; let cut = false;
    while (out.length > 1 && JSON.stringify(out).length > 10_000) { out = out.slice(0, -1); cut = true; }
    return { source: 'Engine database (read only)', note: `${out.length} rows${r.rows.length > limit || cut ? ' (more exist)' : ''}`, data: { columns: cols, rows: out, more: r.rows.length > limit || cut } };
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

// ---------- n8n (GET only) ----------
let n8nFetch: typeof fetch | undefined;
export function _setChatN8nFetch(f: typeof fetch | undefined): void { n8nFetch = f; }
/** An n8n workflow id as n8n writes it: letters, digits, '-' and '_' (ids like cZtV7nPH2rZhwpDWgR_ak; stripping '_'/'-' made Riley's reads 404, 2026-12-11). Pure. */
export const n8nId = (v: unknown) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '');

async function n8nGet(cfg: Pick<Config, 'n8nApiKey' | 'n8nBaseUrl'>, path: string): Promise<any> {
  if (!cfg.n8nApiKey) throw new Error('n8n is not connected on this server (N8N_API_KEY)');
  const r = await (n8nFetch ?? fetch)(`${cfg.n8nBaseUrl.replace(/\/+$/, '')}/api/v1${path}`, { method: 'GET', headers: { 'X-N8N-API-KEY': cfg.n8nApiKey, accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`n8n ${path.split('?')[0]}: HTTP ${r.status}`);
  return r.json();
}

export async function n8nExecutions(cfg: Pick<Config, 'n8nApiKey' | 'n8nBaseUrl'>, input: { status?: unknown; workflow_id?: unknown; execution_id?: unknown; limit?: unknown }) {
  if (input.execution_id) {
    const id = String(input.execution_id).replace(/\D/g, '');
    if (!id) throw new Error('execution_id: digits');
    const x = await n8nGet(cfg, `/executions/${id}?includeData=true`);
    const rd = x?.data?.resultData ?? {};
    return {
      source: 'n8n executions', note: `execution ${id} ${x?.status ?? ''}`,
      data: scrubDeep({ id, workflow_id: x?.workflowId, workflow: x?.workflowData?.name, status: x?.status, started: x?.startedAt, stopped: x?.stoppedAt, last_node: rd.lastNodeExecuted,
        error: rd.error ? { message: rd.error.message, node: rd.error.node?.name, description: rd.error.description } : null,
        nodes_run: Object.keys(rd.runData ?? {}).slice(0, 40) }),
    };
  }
  const status = ['error', 'success', 'waiting', 'running', 'canceled'].includes(String(input.status)) ? String(input.status) : 'error';
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
  const wf = input.workflow_id ? `&workflowId=${encodeURIComponent(n8nId(input.workflow_id))}` : '';
  const r = await n8nGet(cfg, `/executions?status=${status}&limit=${limit}${wf}`);
  const rows = (Array.isArray(r?.data) ? r.data : []).map((e: any) => ({ id: String(e.id), workflow_id: e.workflowId, workflow: e.workflowData?.name ?? null, status: e.status ?? status, started: e.startedAt, stopped: e.stoppedAt, mode: e.mode }));
  return { source: 'n8n executions', note: `${rows.length} ${status} executions`, data: scrubDeep(rows) };
}

export async function n8nWorkflows(cfg: Pick<Config, 'n8nApiKey' | 'n8nBaseUrl'>, input: { search?: unknown; workflow_id?: unknown }) {
  if (input.workflow_id) {
    const w = await n8nGet(cfg, `/workflows/${encodeURIComponent(n8nId(input.workflow_id))}`);
    return {
      source: 'n8n workflows', note: `workflow ${w?.name ?? input.workflow_id}`,
      data: scrubDeep({ id: w?.id, name: w?.name, active: w?.active, updated: w?.updatedAt, nodes: (w?.nodes ?? []).slice(0, 60).map((n: any) => ({ name: n.name, type: n.type, disabled: n.disabled === true })) }),
    };
  }
  const words = String(input.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const out: any[] = []; let cursor = '';
  for (let i = 0; i < 10; i++) {
    const r = await n8nGet(cfg, `/workflows?limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...(Array.isArray(r?.data) ? r.data : []));
    cursor = r?.nextCursor ?? '';
    if (!cursor) break;
  }
  const hits = out.filter((w) => words.every((x) => String(w.name ?? '').toLowerCase().includes(x))).slice(0, 50);
  return { source: 'n8n workflows', note: `${hits.length} workflows`, data: hits.map((w) => ({ id: w.id, name: w.name, active: w.active, updated: w.updatedAt })) };
}

// ---------- search inside (n8n_scan here, make_scenarios search in chatMake.ts) ----------
export interface ScanMatcher { label: string; find: (text: string) => { index: number; length: number } | null }
/** Nested quantifiers like (a+)+ can hang the server on a long text: refused. */
const RISKY_REGEX = /\([^)]*[+*}][^)]*\)\s*[+*{]/;
/**
 * "gpt-5" = case-insensitive substring; "/gpt-5(\.\d)?/" = a regex (flags allowed; always case-insensitive). Pure.
 */
export function scanMatcher(raw: unknown): ScanMatcher {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('text: the word or /regex/ to find');
  if (text.length > 200) throw new Error('text: 200 characters at most');
  const m = /^\/(.+)\/([a-z]*)$/s.exec(text);
  if (m) {
    if (RISKY_REGEX.test(m[1])) throw new Error('that regex has a nested repeat like (a+)+ that could hang the scan: simplify it');
    let re: RegExp;
    try { re = new RegExp(m[1], `${m[2].replace(/[gyi]/g, '')}i`); } catch (e) { throw new Error(`bad regex: ${(e as Error).message}`); }
    return { label: text, find: (t) => { const x = re.exec(t); return x && x[0].length ? { index: x.index, length: x[0].length } : null; } };
  }
  const needle = text.toLowerCase();
  return { label: text, find: (t) => { const i = t.toLowerCase().indexOf(needle); return i < 0 ? null : { index: i, length: needle.length }; } };
}
/** Every value, whole (no length or depth cut, unlike scrubDeep): secret-named keys hidden, key-shaped strings redacted. Pure. */
export function scrubAll(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return redactText(v, Number.MAX_SAFE_INTEGER);
  if (typeof v !== 'object') return v;
  if (depth >= 30) return '…';
  if (Array.isArray(v)) return v.map((x) => scrubAll(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = hiddenCol(k) ? '[hidden]' : scrubAll(x, depth + 1);
  return out;
}
/** About 120 characters around a match, redacted again. Pure. */
export function snippetAt(text: string, index: number, length: number, width = 120): string {
  const pad = Math.max(10, Math.floor((width - Math.min(length, width)) / 2));
  const from = Math.max(0, index - pad); const to = Math.min(text.length, index + length + pad);
  return `${from > 0 ? '…' : ''}${redactText(text.slice(from, to), width + 40)}${to < text.length ? '…' : ''}`;
}
/** Hits beyond this many are counted, not listed. */
export const SCAN_MAX_HITS = 200;
/** A scan answer is trimmed to fit the chat (the chat cuts tool answers at 20,000 characters). */
const SCAN_MAX_CHARS = 18_000;
/** Drop listed hits from the end until the answer fits; says how many are listed. Pure. */
export function fitScan<T extends { hits: unknown[]; hits_listed?: number; capped?: boolean }>(out: T, max = SCAN_MAX_CHARS): T {
  while (out.hits.length > 1 && JSON.stringify(out).length > max) { out.hits = out.hits.slice(0, Math.max(1, Math.floor(out.hits.length * 0.8))); out.capped = true; }
  out.hits_listed = out.hits.length;
  return out;
}

export async function n8nScan(cfg: Pick<Config, 'n8nApiKey' | 'n8nBaseUrl'>, input: { text?: unknown; active_only?: unknown }) {
  const match = scanMatcher(input.text);
  const activeOnly = input.active_only !== false;
  const all: any[] = []; let cursor = ''; let pages = 0;
  for (; pages < 40; pages++) {
    const r = await n8nGet(cfg, `/workflows?limit=250${activeOnly ? '&active=true' : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    all.push(...(Array.isArray(r?.data) ? r.data : []));
    cursor = r?.nextCursor ?? '';
    if (!cursor) break;
  }
  const hits: { workflow: string; id: string; active: boolean; node: string; type: string; where: string; snippet: string }[] = [];
  const byWorkflow = new Map<string, { workflow: string; id: string; active: boolean; hits: number }>();
  let total = 0;
  for (const w of all) {
    if (activeOnly && w?.active === false) continue;
    const id = n8nId(w?.id); const name = String(w?.name ?? '');
    for (const n of Array.isArray(w?.nodes) ? w.nodes : []) {
      const fields: [string, string][] = [['node name', String(n?.name ?? '')], ['node type', String(n?.type ?? '')], ['parameters', JSON.stringify(scrubAll(n?.parameters ?? {}))]];
      for (const [where, text] of fields) {
        const f = match.find(text);
        if (!f) continue;
        total++;
        const g = byWorkflow.get(id) ?? { workflow: name, id, active: w?.active === true, hits: 0 };
        g.hits++; byWorkflow.set(id, g);
        if (hits.length < SCAN_MAX_HITS) hits.push({ workflow: name, id, active: w?.active === true, node: String(n?.name ?? ''), type: String(n?.type ?? ''), where, snippet: snippetAt(text, f.index, f.length) });
        break; // one hit per node: its first matching field
      }
    }
  }
  const scanned = all.filter((w) => !activeOnly || w?.active !== false).length;
  const out = fitScan({
    searched_for: match.label, scope: activeOnly ? 'active workflows only (active_only=false to include inactive)' : 'all workflows, active and inactive',
    workflows_scanned: scanned, more_workflows_not_read: Boolean(cursor), workflows_with_hits: byWorkflow.size, hits_total: total,
    capped: total > hits.length, workflows: [...byWorkflow.values()].slice(0, 300), hits,
  } as { hits: typeof hits; hits_listed?: number; capped?: boolean; [k: string]: unknown });
  return {
    source: 'n8n workflows (inside)', note: `${total} hits in ${byWorkflow.size} of ${scanned} workflows${out.capped ? ` (${out.hits_listed} listed)` : ''}`,
    data: out,
  };
}

// ---------- chat history (owner only) ----------
export async function chatSearch(db: Db, who: Who, input: { search?: unknown; agent?: unknown; days?: unknown; limit?: unknown }) {
  if (!who.owner) throw new Error('chat history search is for the owner only');
  const words = String(input.search ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 5).map((w) => `%${w.replace(/[%_\\]/g, '')}%`);
  if (!words.length) throw new Error('search: words to find');
  const days = Math.min(365, Math.max(1, Number(input.days) || 60));
  const limit = Math.min(30, Math.max(1, Number(input.limit) || 15));
  const r = await db.query(`SELECT m.id, m.thread_id, m.role, m.author, left(m.text, 4000) AS text, m.created_at, t.agent, t.title, t.asked_by
    FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id
    WHERE m.created_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR t.agent=$2)
      AND (SELECT bool_and(lower(m.text) LIKE w) FROM unnest($3::text[]) w)
    ORDER BY m.id DESC LIMIT $4`, [days, input.agent ? String(input.agent) : null, words, limit]);
  return {
    source: 'HQ chat history', note: `${r.rows.length} messages`,
    data: r.rows.map((x) => ({ chat: Number(x.thread_id), chat_title: x.title, agent: x.agent, asked_by: x.asked_by, from: x.author, at: iso(x.created_at), text: redactText(x.text, 3000) })),
  };
}

/** Every agent reads the engine (Alex 2026-12-02: full access for every agent; engine_sql stays owner-only). */
export const ENGINE_AGENTS: string[] = ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'];
export const ENGINE_TOOLS = [
  { name: 'engine_job', description: 'One engine job by number: kind, status, input, result, error, its steps and its log lines. Use it for "why did job N fail?".', input_schema: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'], additionalProperties: false } },
  { name: 'engine_errors', description: 'Failed and needs-review engine jobs of the last N hours, grouped by kind, with the newest error and job number of each.', input_schema: { type: 'object', properties: { hours: { type: 'integer', minimum: 1, maximum: 336 }, kind: { type: 'string', description: 'Start of a job kind, e.g. leadlist. or campaign.launch' } }, additionalProperties: false } },
  { name: 'engine_queue', description: 'The engine queue right now: queued and running jobs by kind, stuck running jobs (lease ended), the oldest waiting job.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'engine_logs', description: "The engine's own log lines (info / warn / error), newest first, by words, level, job or hours.", input_schema: { type: 'object', properties: { search: { type: 'string' }, level: { type: 'string', enum: ['info', 'warn', 'error'] }, job_id: { type: 'integer' }, hours: { type: 'integer', minimum: 1, maximum: 168 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'engine_deploy', description: 'Which commit the engine runs, the newest commit on main, how many commits wait to be deployed, the deploy check\'s last problem.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'n8n_executions', description: 'n8n runs (read-only): the latest by status (default error) or one workflow, or one execution with its error and failing node.', input_schema: { type: 'object', properties: { status: { type: 'string', enum: ['error', 'success', 'waiting', 'running', 'canceled'] }, workflow_id: { type: 'string' }, execution_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'n8n_workflows', description: 'n8n workflows (read-only): find by words in the name, or one workflow with its nodes. Names often do not say what a workflow does: to find where something is USED, use n8n_scan.', input_schema: { type: 'object', properties: { search: { type: 'string' }, workflow_id: { type: 'string' } }, additionalProperties: false } },
  { name: 'n8n_scan', description: 'Search INSIDE every n8n workflow (read-only): node names, node types and every node parameter (models, prompts, URLs, code, credentials names) for a word or a /regex/. Use it for "where do we use X?" (e.g. text "gpt-5" or /gpt-5(\\.\\d)?/). Returns each hit: workflow, id, active, node, type and a short snippet. Active workflows only unless active_only is false.', input_schema: { type: 'object', properties: { text: { type: 'string', description: 'Case-insensitive words, or /regex/' }, active_only: { type: 'boolean', description: 'Default true' } }, required: ['text'], additionalProperties: false } },
] as const;
export const ENGINE_SQL_TOOL = { name: 'engine_sql', description: 'One read-only SELECT on the engine database (Postgres): jobs, steps, events, campaign_plans, hq_agent_tasks, hq_chat_messages, lead_* and more. READ ONLY transaction, 5 s, at most 50 rows; logins, sessions and secrets tables are refused. Use it when the other engine tools do not answer.', input_schema: { type: 'object', properties: { query: { type: 'string', description: 'One SELECT (or WITH … SELECT); no semicolons' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'], additionalProperties: false } } as const;
export const CHAT_SEARCH_TOOL = { name: 'chat_search', description: "Search every HQ chat (yours and the other agents', Ada's asks too) for words: the chat, agent, who wrote it, when, the text.", input_schema: { type: 'object', properties: { search: { type: 'string' }, agent: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 365 }, limit: { type: 'integer', minimum: 1, maximum: 30 } }, required: ['search'], additionalProperties: false } } as const;
