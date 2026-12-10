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
import { publish, registerLiveCache } from '../instant/live.js';
import { AGENT_NAMES, pilesFor, type AgentName } from './agents.js';
import { canTalkTo } from './chat.js';
import { cachedPendingDecisions, groupByPile, type DecisionCard, type HqAirtable } from './decisions.js';
import { manualIssues, loadNeeds, needCounts, rankNeeds, type NeedExtras, type NeedItem, type RileyIssue } from './needs.js';
import { slackToMarkdown } from './reports.js';
import { jobHealth, teamCheck } from './team.js';
import { todayActivity, todayCampaigns, todayWeek } from './today.js';
import type { BisonStatsFn } from './clientProfit.js';
import { pendingCount } from './users.js';
import type { HqUser } from './auth.js';
import { setPagesWarm } from './warm.js';
import { cachedInbox, replyBrief } from './inbox.js';

/** Josh's Today (2026-12-01): a member's team panel shows only the agents that work for him (Riley is systems). */
export const MEMBER_TEAM: readonly AgentName[] = ['Ada', 'Echo'];

export const TODAY_VIEW = {
  /** GET /today waits at most this long for the reads; the rest comes from the last copy or shows as pending. */
  budgetMs: 1_200,
  /** With a last copy to fall back on, wait only this long for a fresh read (most are this fast: the sources are cached). */
  staleWaitMs: 800,
  /** How long the scorecard waits for EmailBison inside a read (the totals keep reading, cached). */
  sentWaitMs: 15_000,
  /** A copy younger than this is served as is (no read, no "Showing the copy from…" line). */
  warmMs: 5 * 60_000,
  /** The background refresher skips while no owner has used HQ for this long (saves Airtable calls overnight). */
  idleMs: 30 * 60_000,
  /** A change the Airtable bridge saw starts a refresh at most this often. */
  debounceMs: 60_000,
  /** A nudge waits at least this long, so a burst of bridge changes is one refresh. */
  nudgeDelayMs: 2_000,
} as const;

/** Every Today view of this process (normally one), so the Airtable bridge can say "something changed". */
const views = new Set<{ nudge: (now?: number) => void }>();
/** The Airtable bridge saw a change (scheduler.ts): each view refreshes soon (debounced, at most once a minute). */
export function nudgeToday(): void { for (const v of views) v.nudge(); }

export type TodayPart = 'decisions' | 'needs' | 'campaigns' | 'week' | 'activity';
type Role = 'owner' | 'member';
export interface TodayDeps {
  db: Db; at: HqAirtable | undefined; stats?: BisonStatsFn;
  /** The latest reports Today lists (server.ts reports()). */
  reports: (owner: boolean) => Promise<unknown[]>;
  /** The founder items (sales calls today, clients at risk, deploy needed). */
  extras: NeedExtras;
  /**
   * The other pages' sources, read again in the same refresh cycle before Today's own read (which then finds them
   * cached): Campaigns and Clients never wait on Airtable either (warm.ts, 2026-11-30). Never throws.
   */
  alsoWarm?: () => Promise<unknown>;
}
interface Settled<T> { ok: boolean; v?: T }
interface Build {
  role: Role; started: number;
  parts: { replyBrief?: Settled<Brief | null>; core?: Settled<Core>; decisions?: Settled<DecisionCard[]>; needsQuick?: Settled<NeedsOut>; needs?: Settled<NeedsOut>; campaigns?: Settled<unknown>; week?: Settled<unknown>; activity?: Settled<unknown> };
  core: Promise<Core>;
  done: Promise<TodayPayload>;
  blockErrors: string[];
}
interface Core { brief: Brief | null; clientReport?: Brief | null; team: unknown[]; reports: unknown[]; signups?: number }
interface Brief { title: string; body: string; created: string; dryRun: boolean; /** The saved report (HQ opens the full text at report/<id>). */ id?: number; /** Who wrote it (a member's reply brief: Atlas); absent = Ada. */ agent?: string; /** Structured view (Atlas's client report: colored cards). */ data?: unknown }
interface NeedsOut { items: NeedItem[]; errors: string[] }
export interface TodayPayload {
  signups?: number; brief: Brief | null; /** Atlas's daily client report (owner only, 2026-12-10). */ clientReport?: Brief | null; team: unknown[]; activity: unknown | null;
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
  const visible = owner ? AGENT_NAMES.filter((a) => canTalkTo(user, a)) : AGENT_NAMES.filter((a) => MEMBER_TEAM.includes(a) && canTalkTo(user, a));
  const now = Date.now();
  const b = { role, started: now, parts: {} } as Build;
  const { db, at } = d;
  // Airtable first (the pacer is first come, first served): the small, important reads queue before the big ones.
  const decisions = at ? cachedPendingDecisions(at) : Promise.reject(new Error('no database connection'));
  const issues: Promise<RileyIssue[]> = owner && at ? manualIssues(at).catch(() => []) : Promise.resolve([]);
  settle(decisions, (s) => { b.parts.decisions = s; });
  decisions.catch(() => undefined);
  const core = (async (): Promise<Core> => {
    const [health, brief, recent, signups, clients] = await Promise.all([
      jobHealth(db),
      db.query(`SELECT * FROM hq_reports WHERE kind='brief' ORDER BY id DESC LIMIT 1`).then((r) => r.rows[0] ?? null),
      d.reports(owner),
      owner ? pendingCount(db) : Promise.resolve(undefined),
      owner ? db.query(`SELECT * FROM hq_reports WHERE kind='client_report' ORDER BY id DESC LIMIT 1`).then((r) => r.rows[0] ?? null) : Promise.resolve(null),
    ]);
    let briefOut: Brief | null = brief ? { id: Number(brief.id), title: brief.title, body: brief.body, created: new Date(brief.created_at).toISOString(), dryRun: brief.dry_run } : null;
    const clientReport: Brief | null = clients ? { id: Number(clients.id), title: clients.title, body: clients.body, created: new Date(clients.created_at).toISOString(), dryRun: clients.dry_run, agent: 'Atlas', data: clients.data ?? undefined } : null;
    if (!briefOut) {
      // Before the first saved brief: the text of the latest ada.brief job.
      const j = (await db.query(`SELECT result, updated_at, dry_run FROM jobs WHERE kind='ada.brief' AND status='succeeded' ORDER BY id DESC LIMIT 1`)).rows[0];
      const t = String(j?.result?.text ?? '');
      if (t) { const [first, ...rest] = t.split('\n'); briefOut = { title: first.replace(/\*/g, ''), body: slackToMarkdown(rest.join('\n')), created: new Date(j.updated_at).toISOString(), dryRun: j.dry_run }; }
    }
    // A member's brief is Atlas's brief about replies only (Alex 2026-12-01): its own part below, never Ada's.
    if (!owner) briefOut = null;
    // The team check says whether each agent ran; decisions waiting are in the to-do line, not here.
    return { brief: briefOut, ...(owner ? { clientReport } : {}), team: teamCheck(health, [], Date.now(), visible), reports: recent, ...(owner ? { signups: signups as number } : {}) };
  })();
  settle(core, (s) => { b.parts.core = s; });
  // A member's brief: Atlas's about replies, from the Inbox's copy (its own part: a cold Emails read never holds Today up).
  const memberBrief: Promise<Brief | null> = owner || !at ? Promise.resolve(null)
    : cachedInbox(at).then((x) => ({ ...replyBrief(x.rows), created: x.readAt, dryRun: false })).catch(() => null);
  if (!owner) settle(memberBrief, (s) => { b.parts.replyBrief = s; });
  b.core = core;
  const decided = decisions.catch(() => null);
  // The to-do twice: first without the slow founder items (sales calls, client health), then complete.
  const quick = (async (): Promise<NeedsOut> => {
    const cards = await decided;
    const n = await loadNeeds(db, at, user, { decisions: cards ?? [], issues: await issues, extras: { deploy: d.extras.deploy }, pm: false, inboxWaitMs: 0 });
    return cards ? n : { ...n, errors: ['Decisions', ...n.errors] };
  })();
  settle(quick, (s) => { b.parts.needsQuick = s; });
  const full = (async (): Promise<NeedsOut> => {
    const cards = await decided;
    const n = await loadNeeds(db, at, user, { decisions: cards ?? [], issues: await issues, extras: d.extras });
    return cards ? n : { ...n, errors: ['Decisions', ...n.errors] };
  })();
  settle(full, (s) => { b.parts.needs = s; });
  const blockErrors: string[] = b.blockErrors = [];
  const block = <T>(name: string, p: () => Promise<T>) => (at ? p() : Promise.reject(new Error('no database connection'))).catch(() => { blockErrors.push(name); return null; });
  const campaigns = block('Campaigns', () => todayCampaigns(at!, db, now));
  const week = block('Replies and emails sent', () => todayWeek(at!, db, now, d.stats, TODAY_VIEW.sentWaitMs));
  const activity = block('Activity Log', () => todayActivity(at!, visible, now));
  settle(campaigns, (s) => { b.parts.campaigns = s; });
  settle(week, (s) => { b.parts.week = s; });
  settle(activity, (s) => { b.parts.activity = s; });
  b.done = Promise.all([core, memberBrief, decided, full.catch(() => null), campaigns, week, activity]).then(() => assemble(b, null));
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
  const core: Core = p.core?.ok ? p.core.v! : { brief: last?.brief ?? null, clientReport: last?.clientReport ?? null, team: last?.team ?? [], reports: last?.reports ?? [], ...(owner ? { signups: last?.signups ?? 0 } : {}) };
  const cards = p.decisions ? (p.decisions.ok ? p.decisions.v! : []) : null;
  let decisions: Record<string, number>;
  // Replies are the Inbox line in Do now, not a Decisions pile (2026-12-01).
  if (cards) { const piles = groupByPile(cards, owner); decisions = Object.fromEntries(pilesFor(owner).filter((k) => k !== 'Replies').map((k) => [k, piles[k]?.length ?? 0])); }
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
    ...(owner ? { signups: (core as Core).signups ?? 0, clientReport: core.clientReport ?? null } : {}),
    brief: owner ? core.brief : p.replyBrief?.ok ? p.replyBrief.v ?? null : last?.brief ?? null, team: core.team, activity, decisions, needs, campaigns, week,
    blockErrors: [...b.blockErrors], reports: core.reports,
    pending: [...new Set(pending)], asOf: new Date(b.started).toISOString(), ...(stale ? { stale: true } : {}),
  };
}

const body = (x: TodayPayload) => JSON.stringify({ ...x, asOf: '', stale: undefined });

/**
 * One Today view per HQ server: the last good copy per role, and the reads in flight.
 * The warm refresher (2026-11-29, "Today never waits on Airtable"; startRefresher): every TODAY_REFRESH_MIN minutes
 * (and soon after the Airtable bridge sees a change: nudge, at most once a minute) it reads every part again in the
 * background, one refresh at a time, only while an owner has used HQ in the last 30 minutes. While it runs, a copy
 * younger than warmMs is served as is: no Airtable call, no "Showing the copy from…" line. Something that changed
 * (a live "today" / "needs" / "decisions" event that drops caches: a press, a job end) marks the copy old, so the
 * next look reads fresh as before. The Airtable pacer is not touched.
 */
export function createTodayView(deps: TodayDeps, opts: Partial<Record<keyof typeof TODAY_VIEW, number>> = {}) {
  const L = { ...TODAY_VIEW, ...opts };
  const last = new Map<Role, TodayPayload>();
  /** The newest finished copy per role wins (an older read that ends later never replaces it). */
  const newest = new Map<Role, number>();
  /** When each role last opened HQ (ms); the refresher reads only for roles seen within idleMs. */
  const seenAt = new Map<Role, number>();
  /** Copies something changed since (the next look reads fresh). */
  const dirtyAt = new Map<Role, number>();
  let warm = false, running: Promise<number> | null = null, lastNudgeRun = 0, nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  const keepFor = (role: Role, started: number, x: TodayPayload) => {
    if (started >= (newest.get(role) ?? 0)) { last.set(role, x); newest.set(role, started); }
    if (started >= (dirtyAt.get(role) ?? 0)) dirtyAt.delete(role); // read after the change: it shows it
  };
  /** One background read of every part for each role seen lately; never two at once. Returns how many roles it read. */
  const refresh = (now = Date.now()): Promise<number> => {
    if (running) return running;
    const roles = ([...seenAt].filter(([, t]) => now - t <= L.idleMs).map(([r]) => r));
    if (!(seenAt.get('owner') && now - seenAt.get('owner')! <= L.idleMs)) return Promise.resolve(0);
    running = (async () => {
      let n = 0;
      // Campaigns, Clients (and the call feedback, inboxes, money they read) first: Today's read then finds them warm.
      if (deps.alsoWarm) await deps.alsoWarm().catch(() => undefined);
      for (const role of roles) {
        const b = startBuild(deps, role);
        try {
          const before = last.get(role), full = await b.done;
          keepFor(role, b.started, full); n++;
          // Something new: the open Today pages reload from the warm copy (notify only: no cache is dropped, no loop).
          if (before && body(before) !== body(full)) publish(['today'], { notifyOnly: true, ownerOnly: role === 'owner' });
        } catch { /* the next refresh tries again */ }
      }
      return n;
    })().finally(() => { running = null; });
    return running;
  };
  const view = {
    /** An HQ request from this person (server.ts): the refresher keeps Today warm while an owner uses HQ. */
    seen(user: Pick<HqUser, 'role'>, now = Date.now()) { seenAt.set(roleOf(user), now); },
    refresh,
    /** The bridge saw a change: refresh soon, at most once per debounceMs, one timer at a time. */
    nudge(now = Date.now()) {
      if (!warm || nudgeTimer) return;
      const wait = Math.max(L.nudgeDelayMs, lastNudgeRun + L.debounceMs - now);
      nudgeTimer = setTimeout(() => { nudgeTimer = null; lastNudgeRun = Date.now(); void refresh().catch(() => undefined); }, wait);
      nudgeTimer.unref?.();
    },
    /** Start the warm refresher (everyMs > 0). Returns the stop. */
    startRefresher(everyMs: number): () => void {
      if (!(everyMs > 0)) return () => undefined;
      warm = true;
      // The pages' copies are served while younger than one refresh + 2 minutes (warm.ts).
      if (deps.alsoWarm) setPagesWarm(everyMs + 2 * 60_000);
      const t = setInterval(() => { void refresh().catch(() => undefined); }, everyMs); t.unref?.();
      const off = (['today', 'needs', 'decisions'] as const).map((topic) => registerLiveCache(topic, () => { const t = Date.now(); for (const r of last.keys()) dirtyAt.set(r, t); }));
      views.add(view);
      return () => { clearInterval(t); if (nudgeTimer) clearTimeout(nudgeTimer); nudgeTimer = null; warm = false; if (deps.alsoWarm) setPagesWarm(0); for (const f of off) f(); views.delete(view); };
    },
    /**
     * Today for this person, within the budget. Never throws for an Airtable problem (a part that fails is
     * named in the errors; the rest shows).
     */
    async get(user: Pick<HqUser, 'role'>): Promise<TodayPayload> {
      const role = roleOf(user);
      const now = Date.now();
      view.seen(user, now);
      const copy = last.get(role);
      const copyAge = copy ? now - Date.parse(copy.asOf) : Infinity;
      // Warm: the refresher keeps this copy fresh, so it is the answer (0 Airtable calls).
      if (warm && copy && !dirtyAt.has(role) && !copy.pending.length && copyAge <= L.warmMs) { const { stale: _s, ...rest } = copy; return rest; }
      const b = startBuild(deps, role);
      const keep = (x: TodayPayload) => keepFor(role, b.started, x);
      const wait = last.has(role) ? L.staleWaitMs : L.budgetMs;
      const timer = new Promise<'late'>((r) => { const t = setTimeout(() => r('late'), wait); t.unref?.(); });
      const first = await Promise.race([b.done, timer]);
      if (first !== 'late') { keep(first); return first; }
      await b.core.catch(() => undefined); // Postgres only: always there
      const served = assemble(b, last.get(role) ?? null);
      // Warm: the "Showing the copy from..." line only for a copy older than warmMs, with that copy's own time.
      if (warm && served.stale && copy) { if (copyAge <= L.warmMs) delete served.stale; else served.asOf = copy.asOf; }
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
  return view;
}
export type TodayView = ReturnType<typeof createTodayView>;
