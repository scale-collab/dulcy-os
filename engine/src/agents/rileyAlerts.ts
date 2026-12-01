// Riley tells Alex about n8n errors in chat (Alex 2026-11-30: "I never want to see an error in my email first").
//   • riley.collect reads n8n's failed runs (N8N_API_KEY; or the n8n Error Workflow's webhook) as before. Each run's
//     error is grouped by workflow + error text (the same signature as System Issues, numbers and ids stripped).
//   • A NEW group (never seen, or quiet for a day and back) makes ONE Riley message in Alex's chat with Riley:
//     "n8n: <workflow> failed: <short cause>. I'm on it." — or "Needs you" when it is a login / key / quota problem
//     Riley cannot fix (she never touches n8n logins). Repeats only raise the group's count: no new message.
//     At most 10 messages per run; more new groups in the same run come as one "and N more" message.
//   • The push follows agentMessages.ts: one per agent per 10 minutes, none while Alex is in HQ, none in quiet hours,
//     and his "System errors" switch.
//   • Riley's page shows "Riley watches n8n errors: last check <time>, N new today". If the check has not run for
//     30 minutes while it should, Riley says so in chat once (rileyHealthCheck, from the agent watch loop).
// Read only: nothing in n8n is changed here. The error EMAILS ("N8N Email Error" workflow) are switched off by Alex's ✅
// on a Riley card only after he confirms these chat alerts work for a day (engine/GUIDE.md "Where Alex hears about things").
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { signature, cleanText, type Found } from './riley.js';
import { agentMessageSafe } from '../hq/agentMessages.js';
import { hookOn } from '../instant/jobs.js';
import { nyDay, nyWallToUtc } from '../hq/urgentCalls.js';

export const RILEY_WATCH = {
  /** A group quiet for this long that fails again is "new" again (a new message). */
  quietMs: 24 * 3_600_000,
  /** Messages per collect run (more new groups: one "and N more" message). */
  perRun: 10,
  /** The check is late after this long: Riley says so in chat. */
  staleMs: 30 * 60_000,
} as const;

/** A login, key, permission or quota problem: Riley cannot fix it (she never touches n8n logins). Pure. */
const NEEDS_ALEX = /\b(401|402|403|unauthori[sz]ed|forbidden|credentials?|invalid (api )?key|api key|access token|token (has )?expired|expired token|oauth|re-?auth\w*|reconnect|permission|access denied|insufficient (credits|funds|balance)|out of credits|quota|billing|payment required|subscription)\b/i;
export const needsAlex = (error: string) => NEEDS_ALEX.test(String(error ?? ''));

/** An n8n workflow id ('y1_4MabcdEFG…'): letters, digits, _ and -, 10+ characters, no space. Pure. */
export const looksLikeWorkflowId = (x: string) => /^[A-Za-z0-9_-]{10,}$/.test(String(x ?? '').trim()) && /\d/.test(String(x));
/** The workflow of an n8n problem: "Workflow › Node" → "Workflow"; a bare id is never shown as the name (2026-12-01). Pure. */
export const workflowOf = (f: Pick<Found, 'where'>) => { const w = String(f.where ?? '').split(' › ')[0].trim(); return !w ? 'n8n (name not sent)' : looksLikeWorkflowId(w) ? `an n8n automation (name not read; id ${w})` : w; };

/** The first sentence of the error, cleaned (emails masked, keys redacted), at most 140 characters. Pure. */
export function shortCause(error: string): string {
  const t = cleanText(String(error ?? '')).replace(/^(NodeApiError|NodeOperationError|Error):\s*/i, '').trim();
  const first = (t.match(/^.{8,}?[.!?](\s|$)/)?.[0] ?? t).trim().replace(/[.!?]$/, '');
  return (first.length > 140 ? `${first.slice(0, 139).trimEnd()}…` : first) || 'error (no message)';
}

export interface ErrorGroup { key: string; workflow: string; cause: string; needsAlex: boolean; runs: number; at: string; executions: string[]; workflowId?: string }
/** The n8n problems of one collect, grouped by workflow + error text (oldest first). Pure. */
export function groupN8n(found: Found[]): ErrorGroup[] {
  const m = new Map<string, ErrorGroup>();
  for (const f of found) {
    if (f.source !== 'n8n') continue;
    const wf = workflowOf(f);
    const key = signature('n8n', wf, f.error);
    const g = m.get(key) ?? { key, workflow: wf, cause: shortCause(f.error), needsAlex: needsAlex(f.error), runs: 0, at: f.at, executions: [], workflowId: String(f.details.workflowId ?? '') || undefined };
    g.runs++;
    if (f.at > g.at) g.at = f.at;
    for (const x of (f.details.executionIds as string[] | undefined) ?? []) if (!g.executions.includes(String(x))) g.executions.push(String(x));
    m.set(key, g);
  }
  return [...m.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/** Riley's chat line for one new error group. Pure. */
export function alertText(g: Pick<ErrorGroup, 'workflow' | 'cause' | 'needsAlex' | 'runs'> & Partial<Pick<ErrorGroup, 'workflowId' | 'executions'>>, back = false): string {
  // The automation's name in the line; its id only in the details at the end (Alex 2026-12-01).
  const name = g.workflow.replace(/\s*\(name not read; id [^)]*\)$/, ' (name not read)');
  const head = `n8n: **${name}** failed: ${g.cause}.`;
  const runs = g.runs > 1 ? ` (${g.runs} runs)` : '';
  const again = back ? ' It came back after a quiet day.' : '';
  const idOf = g.workflowId || /id ([A-Za-z0-9_-]+)\)$/.exec(g.workflow)?.[1] || '';
  const details = idOf || g.executions?.length ? `\n\nDetails: ${[idOf ? `workflow id ${idOf}` : '', g.executions?.length ? `run ${g.executions.slice(0, 3).join(', ')}` : ''].filter(Boolean).join(' · ')}` : '';
  return g.needsAlex
    ? `${head}${runs}${again}\n\n**Needs you:** this is a login, key or quota problem, and I never change n8n logins. Reconnect or top it up in n8n, then tell me here and I'll check the next run.${details}`
    : `${head}${runs}${again} I'm on it: I'll find the cause and put the fix in Decisions → Fixes for your OK.${details}`;
}

/**
 * Record this collect's n8n errors and tell Alex in chat about each NEW group. Returns what it did. Never throws
 * (Riley's collect never fails because a chat message could not be written).
 */
export async function alertN8nErrors(db: Db, found: Found[], now = new Date()): Promise<{ groups: number; fresh: number; messages: number }> {
  const out = { groups: 0, fresh: 0, messages: 0 };
  try {
    const groups = groupN8n(found);
    out.groups = groups.length;
    const fresh: { g: ErrorGroup; back: boolean }[] = [];
    for (const g of groups) {
      const prev = (await db.query(`SELECT last_at FROM hq_riley_n8n_groups WHERE key=$1`, [g.key])).rows[0];
      const back = !!prev && now.getTime() - new Date(prev.last_at).getTime() > RILEY_WATCH.quietMs;
      await db.query(
        `INSERT INTO hq_riley_n8n_groups (key, workflow, cause, needs_alex, runs, first_at, last_at) VALUES ($1,$2,$3,$4,$5,$6,$6)
         ON CONFLICT (key) DO UPDATE SET runs=hq_riley_n8n_groups.runs+EXCLUDED.runs, last_at=GREATEST(hq_riley_n8n_groups.last_at, EXCLUDED.last_at), cause=EXCLUDED.cause, needs_alex=EXCLUDED.needs_alex`,
        [g.key, g.workflow.slice(0, 200), g.cause, g.needsAlex, g.runs, new Date(g.at)]);
      if (!prev || back) fresh.push({ g, back });
    }
    out.fresh = fresh.length;
    const tell = fresh.slice(0, RILEY_WATCH.perRun);
    for (const { g, back } of tell) {
      const posted = await agentMessageSafe(db, 'Riley', alertText(g, back), {
        kind: g.needsAlex ? 'needs_you' : 'update', push: 'error', link: 'agents/Riley',
        dedupeKey: `riley-n8n:${g.key}:${back ? now.toISOString().slice(0, 13) : 'first'}`,
      }, now);
      if (posted.length) {
        out.messages++;
        await db.query(`UPDATE hq_riley_n8n_groups SET alerted_at=$2, alerts=alerts+1, message_id=$3 WHERE key=$1`, [g.key, now, posted[0].messageId]);
      }
    }
    const rest = fresh.slice(RILEY_WATCH.perRun);
    if (rest.length) {
      const names = [...new Set(rest.map((x) => x.g.workflow))];
      const posted = await agentMessageSafe(db, 'Riley', `And ${rest.length} more new n8n error${rest.length === 1 ? '' : 's'} in this check: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ` +${names.length - 8} more` : ''}. I'm on them; each is in System Issues.`, {
        kind: 'update', push: 'error', link: 'agents/Riley', dedupeKey: `riley-n8n-more:${now.toISOString()}`,
      }, now);
      if (posted.length) out.messages++;
      for (const x of rest) await db.query(`UPDATE hq_riley_n8n_groups SET alerted_at=$2, alerts=alerts+1 WHERE key=$1`, [x.g.key, now]);
    }
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'riley n8n chat alerts failed', err: String((e as Error).message ?? e).slice(0, 200) }));
  }
  return out;
}

// ---------- the watch's status (Riley's page) and its health ----------
/** Riley watches n8n errors when RILEY=on and n8n is connected (N8N_API_KEY, or the n8n webhook's secret). */
export function rileyWatchOn(cfg: Pick<Config, 'rileyOn' | 'n8nApiKey' | 'hookSecrets'>): { on: boolean; reason: string } {
  if (!cfg.rileyOn) return { on: false, reason: 'Riley is off on the server (RILEY=on).' };
  if (!cfg.n8nApiKey && !hookOn(cfg, 'n8n')) return { on: false, reason: 'n8n is not connected (N8N_API_KEY), so Riley cannot read its errors yet.' };
  return { on: true, reason: '' };
}

const STARTED = Date.now();
/** The instant today began in New York. */
const nyMidnight = (now: Date) => nyWallToUtc(nyDay(now), '00:00');

export interface RileyWatchStatus { on: boolean; reason: string; lastCheck: string | null; newToday: number; runsToday: number; stale: boolean; staleMinutes: number | null }
/** "Riley watches n8n errors: last check <time>, N new today", and whether the check is late (30+ minutes). */
export async function rileyWatchStatus(db: Db, cfg: Pick<Config, 'rileyOn' | 'n8nApiKey' | 'hookSecrets'>, now = new Date(), startedAt = STARTED): Promise<RileyWatchStatus> {
  const w = rileyWatchOn(cfg);
  const last = (await db.query(`SELECT max(updated_at) AS t FROM jobs WHERE kind='riley.collect' AND status='succeeded'`)).rows[0]?.t;
  const since = nyMidnight(now);
  const today = (await db.query(`SELECT count(*) FILTER (WHERE first_at >= $1 OR alerted_at >= $1)::int AS fresh, COALESCE(sum(runs) FILTER (WHERE last_at >= $1), 0)::int AS runs FROM hq_riley_n8n_groups`, [since])).rows[0];
  const lastMs = last ? new Date(last).getTime() : 0;
  const from = Math.max(lastMs, startedAt);
  const late = now.getTime() - from;
  const stale = w.on && late > RILEY_WATCH.staleMs;
  return {
    ...w, lastCheck: last ? new Date(last).toISOString() : null, newToday: Number(today?.fresh ?? 0), runsToday: Number(today?.runs ?? 0),
    stale, staleMinutes: stale ? Math.floor((now.getTime() - (lastMs || startedAt)) / 60_000) : null,
  };
}

/** The check is late: Riley says so in chat, once per late stretch (a new stretch starts after the next good check). */
export async function rileyHealthCheck(db: Db, cfg: Pick<Config, 'rileyOn' | 'n8nApiKey' | 'hookSecrets'>, now = new Date(), startedAt = STARTED): Promise<boolean> {
  const s = await rileyWatchStatus(db, cfg, now, startedAt);
  if (!s.stale) return false;
  const when = s.lastCheck ? `the last one was ${s.staleMinutes} minutes ago (${new Date(s.lastCheck).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET)` : `none since the engine started ${s.staleMinutes} minutes ago`;
  const posted = await agentMessageSafe(db, 'Riley', `I haven't checked n8n for errors in over 30 minutes: ${when}. Until I do, an n8n error could reach your email before me.\n\n**Needs you:** the engine's riley.collect job is not running. Check the engine is up (Team → Riley shows its last runs) or ask me here what I see.`, {
    kind: 'needs_you', push: 'error', link: 'agents/Riley', dedupeKey: `riley-stale:${s.lastCheck ?? `start:${startedAt}`}`,
  }, now);
  return posted.length > 0;
}
