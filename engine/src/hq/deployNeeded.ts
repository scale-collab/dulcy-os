// "Deploy needed" (Alex 2026-11-29): Alex did not know when code was merged and waiting to deploy
// (Riley only said so in a Slack DM). The engine knows the commit it runs (ENGINE_COMMIT, baked in by
// deploy/deploy.sh) and asks GitHub what `main` has on top of it:
//   GET https://api.github.com/repos/<GITHUB_REPO>/compare/<running>...main   (GITHUB_TOKEN, read only)
// every 3 minutes, and when the owner opens To-do or Today (at most once a minute). When main is ahead:
//   • To-do gets one item "Deploy needed: 5 changes waiting" (who: Riley / Sienna / Claude from the
//     merged branch names, up to 8 PR titles with links, and the command to copy),
//   • Today gets a small banner at the top,
//   • the owner's phone gets ONE push per waiting batch (never twice for the same main commit),
//   • open pages update at once (SSE topics needs + today, owner only).
// It disappears by itself after a deploy: the new engine runs a newer ENGINE_COMMIT, so the stored
// batch no longer matches and the next look finds main caught up.
// Fails quiet, never a false alarm: no ENGINE_COMMIT = unknown = nothing shown; no token = off (said
// once in the log); 401/403 = one Riley-style log line, nothing shown; a rate limit = wait until
// GitHub's reset. Owner only (members never see it, never trigger a GitHub call). The token is only
// ever put in the Authorization header: never logged, stored or returned.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import { publish } from '../instant/live.js';
import { notifySafe, pushText } from './push.js';

export const DEPLOY_COMMAND = 'cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh';
export const DEPLOY_LIMITS = {
  /** The background look. */
  everyMs: 3 * 60_000,
  /** A page load looks again at most this often. */
  pageMs: 60_000,
  /** PR titles / first lines shown. */
  maxItems: 8,
  /** After 401/403: look again after this long (the token may be fixed in the meantime). */
  authBackoffMs: 60 * 60_000,
  /** GitHub does not know the running commit (404/422): look again after this long. */
  missingBackoffMs: 15 * 60_000,
  /** A rate limit without a reset time: wait this long; a reset time is kept between 1 and 60 minutes. */
  rateBackoffMs: 15 * 60_000,
  timeoutMs: 10_000,
} as const;

export type DeployWho = 'Riley' | 'Sienna' | 'Claude' | 'Other';
const WHO_ORDER: DeployWho[] = ['Riley', 'Sienna', 'Claude', 'Other'];
export interface DeployChange { who: DeployWho; title: string; pr: number | null; url: string; sha: string; at: string }
export interface DeployGroup { who: DeployWho; count: number; label: string }
export interface DeployView {
  /** Short commits: what the server runs, what main is. */
  running: string; main: string;
  /** Commits on main the server does not have (GitHub's ahead_by), and the changes they make up (merged PRs + direct commits). */
  aheadBy: number; changes: number;
  /** "Riley: 3 fixes merged · Claude: 2 changes" */
  summary: string;
  groups: DeployGroup[];
  /** Newest first, at most 8. */
  items: DeployChange[];
  more: number;
  command: string;
  compareUrl: string;
  /** The oldest waiting change (ISO), else when it was seen. */
  since: string;
  checkedAt: string;
}

// ---------- pure ----------
/** A merged branch → who made it: claude/riley-* → Riley, claude/sienna-* → Sienna, other claude/* → Claude, else Other. */
export function whoForBranch(branch: string): DeployWho {
  const b = String(branch ?? '').trim().toLowerCase();
  if (/^claude\/riley-/.test(b)) return 'Riley';
  if (/^claude\/sienna-/.test(b)) return 'Sienna';
  if (/^claude\//.test(b)) return 'Claude';
  return 'Other';
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** "Riley: 3 fixes merged", "Claude: 2 changes". */
export function groupLabel(who: DeployWho, n: number): string {
  return who === 'Riley' ? `Riley: ${plural(n, 'fix', 'fixes')} merged` : `${who}: ${plural(n, 'change', 'changes')}`;
}
const cleanLine = (s: unknown, max = 140) => pushText(s, max);
const SHA = /^[0-9a-f]{40}$/;

export interface GhCommit { sha?: string; commit?: { message?: string; committer?: { date?: string }; author?: { date?: string } }; parents?: { sha?: string }[] }

/**
 * The changes on main, newest first: the first-parent line from main's head (merge commits = merged
 * PRs, other commits = direct pushes). A PR's own commits (reached only through a merge's second
 * parent) are not counted again. Pure.
 */
export function mainlineChanges(commits: GhCommit[], repo: string): DeployChange[] {
  const list = (Array.isArray(commits) ? commits : []).filter((c) => SHA.test(String(c?.sha ?? '')));
  if (!list.length) return [];
  const by = new Map(list.map((c) => [String(c.sha), c]));
  const parentOf = new Set(list.flatMap((c) => (c.parents ?? []).map((p) => String(p?.sha ?? ''))));
  const heads = list.filter((c) => !parentOf.has(String(c.sha)));
  let cur: GhCommit | undefined = heads[heads.length - 1] ?? list[list.length - 1];
  const out: DeployChange[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(String(cur.sha)) && out.length < 1000) {
    seen.add(String(cur.sha));
    out.push(changeOf(cur, repo));
    cur = by.get(String(cur.parents?.[0]?.sha ?? ''));
  }
  return out;
}

/** One mainline commit → what HQ shows. Pure. */
export function changeOf(c: GhCommit, repo: string): DeployChange {
  const sha = String(c.sha ?? '');
  const lines = String(c.commit?.message ?? '').split(/\r?\n/).map((l) => l.trim());
  const first = lines[0] ?? '';
  const body = lines.slice(1).find(Boolean) ?? '';
  const at = String(c.commit?.committer?.date ?? c.commit?.author?.date ?? '');
  const merge = (c.parents ?? []).length > 1;
  const pr = /^Merge pull request #(\d{1,7}) from (\S+)/.exec(first);
  if (merge && pr) {
    const branch = pr[2].includes('/') ? pr[2].slice(pr[2].indexOf('/') + 1) : pr[2];
    return { who: whoForBranch(branch), title: cleanLine(body || branch), pr: Number(pr[1]), url: `https://github.com/${repo}/pull/${pr[1]}`, sha, at };
  }
  const mb = merge ? /^Merge branch '([^']+)'/.exec(first) : null;
  if (mb) return { who: whoForBranch(mb[1]), title: cleanLine(body || first), pr: null, url: `https://github.com/${repo}/commit/${sha}`, sha, at };
  const squash = /\(#(\d{1,7})\)\s*$/.exec(first);
  return {
    who: 'Other', title: cleanLine(first || sha.slice(0, 7)), pr: squash ? Number(squash[1]) : null,
    url: squash ? `https://github.com/${repo}/pull/${squash[1]}` : `https://github.com/${repo}/commit/${sha}`, sha, at,
  };
}

/** Count per who, in a fixed order. Pure. */
export function groupChanges(changes: DeployChange[]): DeployGroup[] {
  return WHO_ORDER.map((who) => ({ who, count: changes.filter((c) => c.who === who).length }))
    .filter((g) => g.count > 0).map((g) => ({ ...g, label: groupLabel(g.who, g.count) }));
}

export interface CompareFacts { aheadBy: number; commits: GhCommit[] }
/**
 * GitHub's compare answer → the view, or null when main has nothing the server lacks (ahead_by 0) or
 * the running commit is unknown. Pure.
 */
export function buildView(running: string, cmp: CompareFacts, repo: string, now = new Date()): DeployView | null {
  if (!SHA.test(running)) return null;
  const aheadBy = Math.max(0, Math.floor(Number(cmp.aheadBy) || 0));
  if (!aheadBy) return null;
  const changes = mainlineChanges(cmp.commits, repo);
  const head = changes[0]?.sha ?? '';
  const n = changes.length || aheadBy;
  const groups = groupChanges(changes);
  const dates = changes.map((c) => c.at).filter((x) => Number.isFinite(Date.parse(x))).sort();
  return {
    running: running.slice(0, 7), main: head.slice(0, 7), aheadBy, changes: n,
    summary: groups.length ? groups.map((g) => g.label).join(' · ') : plural(n, 'change', 'changes'),
    groups, items: changes.slice(0, DEPLOY_LIMITS.maxItems), more: Math.max(0, changes.length - DEPLOY_LIMITS.maxItems),
    command: DEPLOY_COMMAND, compareUrl: `https://github.com/${repo}/compare/${running.slice(0, 12)}...main`,
    since: dates[0] ?? now.toISOString(), checkedAt: now.toISOString(),
  };
}

/** The push for a new waiting batch (owner only). Pure. */
export function deployPushEvent(v: DeployView, mainSha: string) {
  return {
    type: 'deploy' as const, audience: 'owner' as const, agent: 'Riley',
    title: `Deploy needed: ${plural(v.changes, 'change', 'changes')} waiting`,
    body: `${v.summary}. Open To-do to copy the command.`, url: 'needs', dedupeKey: `deploy:${mainSha}`,
  };
}

// ---------- state (Postgres, one row) ----------
interface StateRow {
  running: string | null; main_sha: string | null; ahead_by: number; waiting: boolean; view: DeployView | null; status: string | null; problem: string | null;
  checked_at: Date | null; backoff_until: Date | null; pushed_main: string | null; pushed_running: string | null;
}
async function readState(db: Db): Promise<StateRow | null> {
  return (await db.query(`SELECT running, main_sha, ahead_by, waiting, view, status, problem, checked_at, backoff_until, pushed_main, pushed_running FROM hq_deploy_state WHERE id=1`)).rows[0] ?? null;
}
async function writeState(db: Db, s: Partial<StateRow>): Promise<void> {
  const cols = Object.keys(s) as (keyof StateRow)[];
  const vals = cols.map((k) => (k === 'view' ? (s.view ? JSON.stringify(s.view) : null) : s[k]));
  await db.query(
    `INSERT INTO hq_deploy_state (id, ${cols.join(', ')}, updated_at) VALUES (1, ${cols.map((_, i) => `$${i + 1}`).join(', ')}, now())
     ON CONFLICT (id) DO UPDATE SET ${cols.map((c) => `${c}=EXCLUDED.${c}`).join(', ')}, updated_at=now()`, vals);
}

// ---------- logging (never the token) ----------
let offLogged = false;
function logOff(): void {
  if (offLogged) return;
  offLogged = true;
  console.log(JSON.stringify({ level: 'info', message: 'Deploy needed is off: GITHUB_TOKEN is not set (HQ shows nothing)' }));
}
/** A Riley System Issue style line: where, what broke, the fix. Said once per problem. */
function rileyLine(title: string, error: string, fix: string): void {
  console.error(JSON.stringify({ level: 'error', message: 'system issue', agent: 'Riley', source: 'Engine', where: 'hq.deploy_needed', title, error, fix }));
}

// ---------- the look ----------
export type DeployStatus = 'ok' | 'unknown' | 'off' | 'auth' | 'rate' | 'error' | 'waiting' | 'busy';
export interface DeployCheck { status: DeployStatus; waiting: boolean; changed: boolean; pushed: boolean; view?: DeployView | null }
export interface DeployDeps { fetchImpl?: typeof fetch; now?: Date }

const header = (h: Headers, k: string) => { try { return h.get(k); } catch { return null; } };

/**
 * Look at GitHub once and store what is waiting. Tells the open pages when it changed and pushes the
 * owner once per new waiting batch. Never throws (a GitHub problem never stops the engine).
 */
export async function checkDeploy(db: Db, cfg: Pick<Config, 'engineCommit' | 'githubToken' | 'githubRepo' | 'githubApiUrl'>, deps: DeployDeps = {}): Promise<DeployCheck> {
  const now = deps.now ?? new Date();
  try {
    const prev = await readState(db);
    const clear = async (status: DeployStatus, extra: Partial<StateRow> = {}): Promise<DeployCheck> => {
      const was = !!prev?.waiting;
      await writeState(db, { waiting: false, view: null, ahead_by: 0, status, checked_at: now, ...extra });
      if (was) publish(['needs', 'today'], { ownerOnly: true });
      return { status, waiting: false, changed: was, pushed: false, view: null };
    };
    if (!cfg.engineCommit) return await clear('unknown', { running: null });
    if (!cfg.githubToken) { logOff(); return await clear('off'); }
    // Waiting out a rate limit (the token's, whatever runs) or a refused token / unknown commit (this commit's).
    if (prev?.backoff_until && new Date(prev.backoff_until).getTime() > now.getTime() && (prev.status === 'rate' || prev.running === cfg.engineCommit)) {
      return { status: (prev.status as DeployStatus) || 'rate', waiting: !!prev.waiting, changed: false, pushed: false };
    }
    let res: Response;
    try {
      res = await (deps.fetchImpl ?? fetch)(`${cfg.githubApiUrl}/repos/${cfg.githubRepo}/compare/${cfg.engineCommit}...main`, {
        headers: { authorization: `Bearer ${cfg.githubToken}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'dulcy-engine' },
        signal: AbortSignal.timeout(DEPLOY_LIMITS.timeoutMs),
      });
    } catch (e) {
      const why = `GitHub did not answer (${String((e as Error)?.name ?? 'error')})`;
      if (prev?.problem !== why) console.warn(JSON.stringify({ level: 'warn', message: 'deploy check: GitHub did not answer', err: String((e as Error)?.name ?? 'error') }));
      await writeState(db, { status: 'error', problem: why, checked_at: now });
      return { status: 'error', waiting: !!prev?.waiting, changed: false, pushed: false };
    }
    const code = res.status;
    const remaining = header(res.headers, 'x-ratelimit-remaining');
    // GitHub's rate limits: 429, or 403 with no requests left / a retry-after (the secondary limit).
    if (code === 429 || (code === 403 && (remaining === '0' || !!header(res.headers, 'retry-after')))) {
      const reset = Number(header(res.headers, 'x-ratelimit-reset')) * 1000;
      const retry = Number(header(res.headers, 'retry-after')) * 1000;
      const wait = Number.isFinite(retry) && retry > 0 ? retry : Number.isFinite(reset) && reset > 0 ? reset - now.getTime() : DEPLOY_LIMITS.rateBackoffMs;
      const ms = Math.min(60 * 60_000, Math.max(60_000, wait));
      await writeState(db, { status: 'rate', checked_at: now, backoff_until: new Date(now.getTime() + ms), running: prev?.running ?? cfg.engineCommit });
      if (prev?.status !== 'rate') console.warn(JSON.stringify({ level: 'warn', message: 'deploy check: GitHub rate limit, waiting', minutes: Math.round(ms / 60_000) }));
      return { status: 'rate', waiting: !!prev?.waiting, changed: false, pushed: false };
    }
    if (code === 401 || code === 403) {
      if (prev?.problem !== 'auth') {
        rileyLine('Deploy needed: GitHub refused the token', `GitHub answered ${code} for ${cfg.githubRepo}`,
          'Make a new fine-grained token (Contents: Read-only, only this repo), put it in engine/deploy/.env as GITHUB_TOKEN with hidden input, then deploy.');
      }
      return await clear('auth', { problem: 'auth', backoff_until: new Date(now.getTime() + DEPLOY_LIMITS.authBackoffMs), running: cfg.engineCommit });
    }
    if (code === 404 || code === 422) {
      const why = `missing:${code}`;
      if (prev?.problem !== why) console.warn(JSON.stringify({ level: 'warn', message: 'deploy check: GitHub does not know the running commit or the repo', status: code, repo: cfg.githubRepo, running: cfg.engineCommit.slice(0, 7) }));
      return await clear('error', { problem: why, backoff_until: new Date(now.getTime() + DEPLOY_LIMITS.missingBackoffMs), running: cfg.engineCommit });
    }
    if (!res.ok) {
      const why = `http:${code}`;
      if (prev?.problem !== why) console.warn(JSON.stringify({ level: 'warn', message: 'deploy check: GitHub error', status: code }));
      await writeState(db, { status: 'error', problem: why, checked_at: now });
      return { status: 'error', waiting: !!prev?.waiting, changed: false, pushed: false };
    }
    let body: any;
    try { body = await res.json(); } catch { body = null; }
    const view = buildView(cfg.engineCommit, { aheadBy: Number(body?.ahead_by ?? 0), commits: Array.isArray(body?.commits) ? body.commits : [] }, cfg.githubRepo, now);
    const mainSha = view ? (view.items[0]?.sha ?? `ahead:${view.aheadBy}`) : null;
    if (!view) return await clear('ok', { running: cfg.engineCommit, main_sha: null, problem: null, backoff_until: null });
    const changed = !prev?.waiting || prev.main_sha !== mainSha || prev.running !== cfg.engineCommit;
    // One push per waiting batch: a new batch = the server runs a commit no push was sent for, and main is a commit never pushed.
    const push = mainSha !== prev?.pushed_main && cfg.engineCommit !== prev?.pushed_running;
    await writeState(db, {
      running: cfg.engineCommit, main_sha: mainSha, ahead_by: view.aheadBy, waiting: true, view, status: 'ok', problem: null, checked_at: now, backoff_until: null,
      ...(push ? { pushed_main: mainSha, pushed_running: cfg.engineCommit } : {}),
    });
    if (push) {
      await notifySafe(db, deployPushEvent(view, mainSha!), now);
      await db.query(`UPDATE hq_deploy_state SET pushed_at=$1 WHERE id=1`, [now]);
    }
    if (changed) publish(['needs', 'today'], { ownerOnly: true });
    return { status: 'ok', waiting: true, changed, pushed: push, view };
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'deploy check failed', err: String((e as Error)?.message ?? e).slice(0, 200) }));
    return { status: 'error', waiting: false, changed: false, pushed: false };
  }
}

// One look at a time per process; a page load looks at most once a minute.
let inflight: Promise<DeployCheck> | null = null;
let lastPageLook = 0;
/** Look now unless a look is already running (then wait for it). */
export function checkDeployOnce(db: Db, cfg: Parameters<typeof checkDeploy>[1], deps: DeployDeps = {}): Promise<DeployCheck> {
  if (inflight) return inflight;
  inflight = checkDeploy(db, cfg, deps).finally(() => { inflight = null; });
  return inflight;
}
/**
 * The owner opened To-do or Today: look again in the background if the last look is older than a
 * minute (the open page updates itself through the live channel when something changed). Members
 * never cause a GitHub call. Returns the look (tests await it) or null when none was started.
 */
export function deployPageLook(db: Db, cfg: Parameters<typeof checkDeploy>[1], user: Pick<HqUser, 'role'>, deps: DeployDeps = {}): Promise<DeployCheck> | null {
  if (user.role !== 'owner' || !cfg.engineCommit || !cfg.githubToken) return null;
  const now = (deps.now ?? new Date()).getTime();
  if (inflight) return inflight;
  if (now - lastPageLook < DEPLOY_LIMITS.pageMs) return null;
  lastPageLook = now;
  const p = (async () => {
    const st = await readState(db).catch(() => null);
    if (st?.checked_at && now - new Date(st.checked_at).getTime() < DEPLOY_LIMITS.pageMs && st.running === cfg.engineCommit) return { status: 'busy' as const, waiting: !!st.waiting, changed: false, pushed: false };
    return checkDeployOnce(db, cfg, deps);
  })();
  return p;
}

/**
 * What the owner sees (null = nothing): only a batch measured against the commit this engine runs, so
 * a deploy hides it at once, before the next look. Members: always null.
 */
export async function deployView(db: Db, cfg: Pick<Config, 'engineCommit' | 'githubToken'>, user: Pick<HqUser, 'role'>): Promise<DeployView | null> {
  if (user.role !== 'owner' || !cfg.engineCommit || !cfg.githubToken) return null;
  const st = await readState(db).catch(() => null);
  if (!st?.waiting || st.running !== cfg.engineCommit || !st.view) return null;
  return st.view;
}

/** The background look every 3 minutes (and once at start). Off without ENGINE_COMMIT or GITHUB_TOKEN (said once). */
export function startDeployWatch(db: Db, cfg: Config, signal: AbortSignal, deps: DeployDeps = {}): void {
  if (!cfg.hqSessionSecret) return;
  if (!cfg.githubToken) { logOff(); return; }
  if (!cfg.engineCommit) {
    console.log(JSON.stringify({ level: 'info', message: 'Deploy needed: the running commit is unknown (ENGINE_COMMIT not set; deploy with engine/deploy/deploy.sh), HQ shows nothing' }));
    void checkDeployOnce(db, cfg, deps); // clears an old batch
    return;
  }
  const tick = () => { void checkDeployOnce(db, cfg, deps); };
  const first = setTimeout(tick, 15_000);
  const t = setInterval(tick, DEPLOY_LIMITS.everyMs);
  signal.addEventListener('abort', () => { clearTimeout(first); clearInterval(t); });
}

/** Tests only. */
export function _resetDeploy(): void { offLogged = false; inflight = null; lastPageLook = 0; }
