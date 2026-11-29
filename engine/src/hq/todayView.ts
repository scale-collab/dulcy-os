// HQ Today, served fast (Alex 2026-11-29: "HQ Today takes 30-45 s to load").
// Measured cause (engine/test/hqTodaySpeed.test.ts): since 2026-11-29 every Airtable request is paced
// (one start every 220 ms per base, the whole process, to stop the 429s), and a cold Today load made 95
// Airtable requests (~21 s with the pacer alone; more while jobs share the pacer), all before the first byte.
// Each live event ("needs" / "today" changed: every job end) made the open page load it all again.
// Now:
//   • each part of the page is read on its own and in parallel (core from Postgres, decisions, the to-do,
//     campaigns, the weekly scorecard, the team check); the reads share the HQ caches (one copy for
//     everyone, single flight) and fewer Airtable requests (the scorecard counts from the Clients source's
//     Emails read instead of its own; the decisions are read once per 15 s);
//   • GET /today answers within TODAY_VIEW.budgetMs: what is ready is fresh; a part not ready yet comes from
//     the last good copy (stale-while-revalidate), or, with no copy (first look after a restart), is listed
//     in `pending` so the page shows that section's skeleton; the read goes on in the background;
//   • when it finishes and differs from what was served, the open pages are told (live "today", notify only:
//     no cache is dropped, so no loop) and reload from the copy at once.
// Deploy needed is never cached: it is read from Postgres on every request (hq/deployNeeded.ts).
import type { Db } from '../db/pool.js';
import { publish } from '../instant/live.js';
import { AGENT_NAMES, pilesFor } from './agents.js';
import { canTalkTo } from './chat.js';
import { cachedPendingDecisions, groupByPile, type DecisionCard, type HqAirtable } from './decisions.js';
import { manualIssues, loadNeeds, needCounts, rankNeeds, type NeedExtras, type NeedItem, type RileyIssue } from './needs.js';
import { slackToMarkdown } from './reports.js';
import { jobHealth, teamCheck } from './team.js';
import { todayActivity, todayCampaigns, todayWeek } from './today.js';
import type { BisonStatsFn } from './clientProfit.js';
import { pendingCount } from './users.js';
import type { HqUser } from './auth.js';

export const TODAY_VIEW = {
  /** GET /today waits at most this long for the reads; the rest comes from the last copy or shows as pending. */
  budgetMs: 1_200,
  /** With a last copy to fall back on, wait only this long for a fresh read (most are this fast: the sources are cached). */
  staleWaitMs: 800,
  /** How long the scorecard waits for EmailBison inside a read (the totals keep reading, cached). */
  sentWaitMs: 15_000,
} as const;

export type TodayPart = 'decisions' | 'needs' | 'campaigns' | 'week' | 'activity';
type Role = 'owner' | 'member';
export interface TodayDeps {
  db: Db; at: HqAirtable | undefined; stats?: BisonStatsFn;
  /** The latest reports Today lists (server.ts reports()). */
  reports: (owner: boolean) => Promise<unknown[]>;
  /** The founder items (sales calls today, clients at risk, deploy needed). */
  extras: NeedExtras;
}
interface Settled<T> { ok: boolean; v?: T }
interface Build {
  role: Role; started: number;
  parts: { core?: Settled<Core>; decisions?: Settled<DecisionCard[]>; needsQuick?: Settled<NeedsOut>; needs?: Settled<NeedsOut>; campaigns?: Settled<unknown>; week?: Settled<unknown>; activity?: Settled<unknown> };
  core: Promise<Core>;
  done: Promise<TodayPayload>;
  blockErrors: string[];
}
interface Core { brief: Brief | null; team: unknown[]; reports: unknown[]; signups?: number }
interface Brief { title: string; body: string; created: string; dryRun: boolean }
interface NeedsOut { items: NeedItem[]; errors: string[] }
export interface TodayPayload {
  signups?: number; brief: Brief | null; team: unknown[]; activity: unknown | null;
  decisions: Record<string, number>;
  needs: { top: NeedItem[]; counts: ReturnType<typeof needCounts>; errors: string[] } | null;
  campaigns: unknown | null; week: unknown | null; blockErrors: string[]; reports: unknown[];
  /** Parts still being read (no copy yet): the page shows their skeleton and reloads when told. */
  pending: TodayPart[];
  /** When this copy was read (ISO); `stale` = an older copy while a newer read goes on. */
  asOf: string; stale?: boolean;
}

const roleOf = (u: Pick<HqUser, 'role'>): Role => (u.role === 'owner' ? 'owner' : 'member');
const settle = <T>(p: Promise<T>, put: (s: Settled<T>) => void): Promise<T> => {
  p.then((v) => put({ ok: true, v }), () => put({ ok: false }));
  return p;
};

/** One read of every part, in parallel. Each part lands in build.parts as soon as it is ready. */
function startBuild(d: TodayDeps, role: Role): Build {
  const owner = role === 'owner';
  const user = { id: 0, email: '', name: '', role } as HqUser;
  const visible = AGENT_NAMES.filter((a) => canTalkTo(user, a));
  const now = Date.now();
  const b = { role, started: now, parts: {} } as Build;
  const { db, at } = d;
  // Airtable first (the pacer is first come, first served): the small, important reads queue before the big ones.
  const decisions = at ? cachedPendingDecisions(at) : Promise.reject(new Error('no Airtable'));
  const issues: Promise<RileyIssue[]> = owner && at ? manualIssues(at).catch(() => []) : Promise.resolve([]);
  settle(decisions, (s) => { b.parts.decisions = s; });
  decisions.catch(() => undefined);
  const core = (async (): Promise<Core> => {
    const [health, brief, recent, signups] = await Promise.all([
      jobHealth(db),
      db.query(`SELECT * FROM hq_reports WHERE kind='brief' ORDER BY id DESC LIMIT 1`).then((r) => r.rows[0] ?? null),
      d.reports(owner),
      owner ? pendingCount(db) : Promise.resolve(undefined),
    ]);
    let briefOut: Brief | null = brief ? { title: brief.title, body: brief.body, created: new Date(brief.created_at).toISOString(), dryRun: brief.dry_run } : null;
    if (!briefOut) {
      // Before the first saved brief: the text of the latest ada.brief job.
      const j = (await db.query(`SELECT result, updated_at, dry_run FROM jobs WHERE kind='ada.brief' AND status='succeeded' ORDER BY id DESC LIMIT 1`)).rows[0];
      const t = String(j?.result?.text ?? '');
      if (t) { const [first, ...rest] = t.split('\n'); briefOut = { title: first.replace(/\*/g, ''), body: slackToMarkdown(rest.join('\n')), created: new Date(j.updated_at).toISOString(), dryRun: j.dry_run }; }
    }
    // The team check says whether each agent ran; decisions waiting are in the to-do line, not here.
    return { brief: briefOut, team: teamCheck(health, [], Date.now(), visible), reports: recent, ...(owner ? { signups: signups as number } : {}) };
  })();
  settle(core, (s) => { b.parts.core = s; });
  b.core = core;
  const decided = decisions.catch(() => null);
  // The to-do twice: first without the slow founder items (sales calls, client health), then complete.
  const quick = (async (): Promise<NeedsOut> => {
    const cards = await decided;
    const n = await loadNeeds(db, at, user, { decisions: cards ?? [], issues: await issues, extras: { deploy: d.extras.deploy } });
    return cards ? n : { ...n, errors: ['Decisions (Airtable)', ...n.errors] };
  })();
  settle(quick, (s) => { b.parts.needsQuick = s; });
  const full = (async (): Promise<NeedsOut> => {
    const cards = await decided;
    const n = await loadNeeds(db, at, user, { decisions: cards ?? [], issues: await issues, extras: d.extras });
    return cards ? n : { ...n, errors: ['Decisions (Airtable)', ...n.errors] };
  })();
  settle(full, (s) => { b.parts.needs = s; });
  const blockErrors: string[] = b.blockErrors = [];
  const block = <T>(name: string, p: () => Promise<T>) => (at ? p() : Promise.reject(new Error('no Airtable'))).catch(() => { blockErrors.push(name); return null; });
  const campaigns = block('Campaigns (Airtable)', () => todayCampaigns(at!, db, now));
  const week = block('Replies and emails sent (Airtable)', () => todayWeek(at!, db, now, d.stats, TODAY_VIEW.sentWaitMs));
  const activity = block('Activity Log (Airtable)', () => todayActivity(at!, visible, now));
  settle(campaigns, (s) => { b.parts.campaigns = s; });
  settle(week, (s) => { b.parts.week = s; });
  settle(activity, (s) => { b.parts.activity = s; });
  b.done = Promise.all([core, decided, full.catch(() => null), campaigns, week, activity]).then(() => assemble(b, null));
  return b;
}

/**
 * The page from what is ready. A part not ready comes from `last` (the previous good copy); with no copy it
 * is listed in `pending`. Pure apart from reading the build.
 */
export function assemble(b: Build, last: TodayPayload | null): TodayPayload {
  const owner = b.role === 'owner';
  const p = b.parts;
  const pending: TodayPart[] = [];
  let stale = false;
  const pick = <T>(key: TodayPart, s: Settled<T> | undefined, fromLast: () => T | null): T | null => {
    if (s) return s.ok ? (s.v ?? null) : null;
    if (last) { stale = true; return fromLast(); }
    pending.push(key);
    return null;
  };
  const core = p.core?.ok ? p.core.v! : { brief: last?.brief ?? null, team: last?.team ?? [], reports: last?.reports ?? [], ...(owner ? { signups: last?.signups ?? 0 } : {}) };
  const cards = p.decisions ? (p.decisions.ok ? p.decisions.v! : []) : null;
  let decisions: Record<string, number>;
  if (cards) { const piles = groupByPile(cards, owner); decisions = Object.fromEntries(pilesFor(owner).map((k) => [k, piles[k]?.length ?? 0])); }
  else if (last) { decisions = last.decisions; stale = true; }
  else { decisions = {}; pending.push('decisions'); }
  // The to-do: complete if ready; else the last complete copy; else the quick one (without sales calls / client health).
  let needs: TodayPayload['needs'] = null;
  const fromItems = (n: NeedsOut) => ({
    // Deploy needed shows as the banner at the top of Today (owner only), so not again in Do now.
    top: n.items.filter((i) => i.kind !== 'deploy').slice(0, 5), counts: needCounts(n.items), errors: n.errors,
  });
  if (p.needs?.ok) needs = fromItems(p.needs.v!);
  else if (p.needsQuick?.ok) {
    // Fresh decisions, tasks and deploy now; the sales calls / client health lines of the last copy until they are read again.
    const carried = last?.needs && !last.pending.includes('needs') ? last.needs.top.filter((i) => i.kind === 'calls' || i.kind === 'clients') : [];
    const q = fromItems(p.needsQuick.v!);
    needs = carried.length ? { ...q, top: rankNeeds([...q.top, ...carried]).slice(0, 5), counts: { ...q.counts, total: q.counts.total + carried.length, now: q.counts.now + carried.filter((i) => i.group === 'now').length, later: q.counts.later + carried.filter((i) => i.group === 'later').length } } : q;
    // With a complete last copy nothing is pending (it had these lines, or it had none); else they still come.
    if (last?.needs && !last.pending.includes('needs')) stale = true; else if (!p.needs) pending.push('needs');
  } else if (last?.needs) { needs = last.needs; stale = true; }
  else if (!p.needs) pending.push('needs');
  const campaigns = pick('campaigns', p.campaigns, () => last!.campaigns);
  const week = pick('week', p.week, () => last!.week);
  const activity = pick('activity', p.activity, () => last!.activity);
  return {
    ...(owner ? { signups: (core as Core).signups ?? 0 } : {}),
    brief: core.brief, team: core.team, activity, decisions, needs, campaigns, week,
    blockErrors: [...b.blockErrors], reports: core.reports,
    pending: [...new Set(pending)], asOf: new Date(b.started).toISOString(), ...(stale ? { stale: true } : {}),
  };
}

const body = (x: TodayPayload) => JSON.stringify({ ...x, asOf: '', stale: undefined });

/** One Today view per HQ server: the last good copy per role, and the reads in flight. */
export function createTodayView(deps: TodayDeps, opts: Partial<typeof TODAY_VIEW> = {}) {
  const L = { ...TODAY_VIEW, ...opts };
  const last = new Map<Role, TodayPayload>();
  /** The newest finished copy per role wins (an older read that ends later never replaces it). */
  const newest = new Map<Role, number>();
  return {
    /**
     * Today for this person, within the budget. Never throws for an Airtable problem (a part that fails is
     * named in the errors; the rest shows).
     */
    async get(user: Pick<HqUser, 'role'>): Promise<TodayPayload> {
      const role = roleOf(user);
      const b = startBuild(deps, role);
      const keep = (x: TodayPayload) => { if (b.started >= (newest.get(role) ?? 0)) { last.set(role, x); newest.set(role, b.started); } };
      const wait = last.has(role) ? L.staleWaitMs : L.budgetMs;
      const timer = new Promise<'late'>((r) => { const t = setTimeout(() => r('late'), wait); t.unref?.(); });
      const first = await Promise.race([b.done, timer]);
      if (first !== 'late') { keep(first); return first; }
      await b.core.catch(() => undefined); // Postgres only: always there
      const served = assemble(b, last.get(role) ?? null);
      // The rest goes on; when it is done and says something new, the open Today pages reload (no cache dropped).
      void b.done.then((full) => {
        keep(full);
        if (body(full) !== body(served)) publish(['today'], { notifyOnly: true, ownerOnly: role === 'owner' });
      }, () => undefined);
      return served;
    },
    /** Tests: the copies. */
    _last: () => last,
  };
}
export type TodayView = ReturnType<typeof createTodayView>;
