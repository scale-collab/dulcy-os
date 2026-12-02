// The bounce agent (Atlas). When the bounce check pauses a campaign (or flags one over 4% that
// has Skip Bounce Pause ticked), bounce.investigate reads that campaign's bounce notices and
// inboxes, names the most likely cause and one fix, and posts it to Slack as a decision.
// On ✅, bounce.fix applies the simple fixes: remove the burned inboxes and resume, or just resume.
// List and gateway fixes are proposed only (they change leads, so Atlas prepares them for Alex).
import type { Stage } from './index.js';
import { PermanentError, NeedsReviewError } from '../errors.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { createAirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { diagnose, readBounce, providerOfMx } from '../campaign/bounceDiagnosis.js';
import { bounceBreakdown, isSoft, type Breakdown } from '../campaign/bounceBreakdown.js';
const isSoftNotice = (r: any) => isSoft(`${r?.subject ?? ''}\n${r?.text_body ?? r?.html_body ?? ''}`);
import { logActivity } from '../activity.js';
import { restAccount, ACCOUNTS, EA } from './accountHealth.js';
import { bounceRate, statsFrom } from '../campaign/bounce.js';
import { firstMx } from '../campaign/mailSystem.js';
import type { Db } from '../db/pool.js';
import { dueIn, trackClose, trackTask } from '../hq/agentTasks.js';

/** MX lookups (step 3: where the bounces land). Swappable in tests. */
// The same DNS lookup as the Lead List SEG filter (campaign/mailSystem.ts: time limit, null MX = none).
let mxLookup: (domain: string) => Promise<string> = firstMx;
export function setMxLookup(f: typeof mxLookup) { mxLookup = f; mxCache.clear(); }
/** MX answers kept a day (one bounce run looks up the same receiving domains many times). '' = none found / failed. */
const mxCache = new Map<string, { mx: string; at: number }>();
const MX_TTL_MS = 86_400_000;
async function mxCached(domain: string): Promise<string> {
  const d = domain.toLowerCase();
  const hit = mxCache.get(d);
  if (hit && Date.now() - hit.at < MX_TTL_MS) return hit.mx;
  let mx = '';
  try { mx = await mxLookup(d); } catch { mx = ''; }
  mxCache.set(d, { mx, at: Date.now() });
  if (mxCache.size > 20_000) mxCache.delete(mxCache.keys().next().value!);
  return mx;
}
/** The first MX host per domain (cached, 8 lookups at a time). '' when none found or the lookup failed / timed out. */
export async function mxFor(domains: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const queue = [...new Set(domains.filter(Boolean).map((d) => d.toLowerCase()))];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let d = queue.shift(); d; d = queue.shift()) out.set(d, await mxCached(d));
  }));
  return out;
}

// HQ: each bounce investigation is one of Riley's tasks (Alex 2026-11-25: bounce protection is the
// agents' work, not Alex's to-do). Opened when the check queues it, moved while it runs, closed when
// fixed; waiting on Alex when the fix needs his ✅. Live runs only.
export const bounceTaskKey = (teamId: number, campaignId: number) => `bounce:${teamId}:${campaignId}`;
const bounceTitle = (i: { name?: string; bounce?: number; campaignId?: number }) => `Bounce check: ${String(i.name ?? `campaign ${i.campaignId}`).replace(/^\[[^\]]+\]\s*/, '').slice(0, 80)}${i.bounce ? ` (${i.bounce}%)` : ''}`;
export async function bounceTaskQueued(db: Db, i: { teamId?: number; campaignId: number; name?: string; workspaceName?: string; bounce?: number }, recordId: string): Promise<void> {
  await trackTask(db, {
    agent: 'Atlas', key: bounceTaskKey(Number(i.teamId), i.campaignId), title: bounceTitle(i), client: i.workspaceName ?? '', status: 'in_progress',
    note: 'Queued: read the bounce codes, inboxes and mail servers', due: dueIn(1), priority: 'high', link: null, decision: null,
    job: { kind: 'bounce.investigate', recordId, input: i as Record<string, unknown> }, waitingUntil: null,
  });
}

// ---------- One bounce card per campaign part (2026-11-30) ----------
// Alex saw the same bounce card twice in Decisions (2026-11-27 ~00:01-00:04 UTC and 2026-11-30 ~00:03-00:07 UTC, both
// Waiting). Cause: bounce.check queues an investigation once per 3-day window (its request key holds
// floor(now / 3 days), which rolls over at 00:00 UTC on 11/27 and 11/30), and each investigation created a new card
// without looking for the one already there. Now the investigation first reads the newest card for that EmailBison
// campaign (Airtable Decisions, by its Action Input) and decides with bounceCardVerdict.
export const BOUNCE_CARD = {
  /** A closed (approved / done / failed) card gets a new one after this long, even with the same numbers. */
  coolDownDays: 7,
  /** "Changed meaningfully": the bounce moved at least this many points (or the campaign was paused since). */
  meaningfulPts: 1,
} as const;
export interface BounceCard { id: string; status: string; bounce: number | null; paused: boolean | null; created: string; title: string }
/** What one check does with the card: post a new one, refresh the numbers on the open one, or nothing. Pure. */
export function bounceCardVerdict(prev: BounceCard | null, now: { bounce: number; paused: boolean }, nowMs = Date.now()): { act: 'new' | 'update' | 'skip'; why: string } {
  if (!prev) return { act: 'new', why: 'no card yet for this campaign part' };
  const was = prev.bounce;
  const rose = was === null ? false : now.bounce - was >= BOUNCE_CARD.meaningfulPts;
  const moved = was === null ? false : Math.abs(now.bounce - was) >= BOUNCE_CARD.meaningfulPts;
  const newlyPaused = now.paused && prev.paused === false;
  const pts = (x: number) => `${Math.round(x * 100) / 100}%`;
  if (prev.status === 'New' || prev.status === 'Waiting') {
    return moved || newlyPaused ? { act: 'update', why: `the open card now says ${pts(now.bounce)}${newlyPaused ? ', paused' : ''} (was ${was === null ? 'UNKNOWN' : pts(was)})` }
      : { act: 'skip', why: `a card for this campaign part is open already (${prev.status})` };
  }
  if (prev.status === 'Rejected') {
    return rose || newlyPaused ? { act: 'new', why: `you rejected the last card at ${was === null ? 'UNKNOWN' : pts(was)}; the bounce is now ${pts(now.bounce)}${newlyPaused ? ' and it is paused' : ''}` }
      : { act: 'skip', why: `you rejected the last card${was === null ? '' : ` at ${pts(was)}`}; posted again only if the bounce rises ${BOUNCE_CARD.meaningfulPts}+ point` };
  }
  const ageDays = (nowMs - Date.parse(prev.created)) / 86_400_000;
  if (moved || newlyPaused) return { act: 'new', why: `the last card (${prev.status}) said ${was === null ? 'UNKNOWN' : pts(was)}; now ${pts(now.bounce)}` };
  if (!(ageDays < BOUNCE_CARD.coolDownDays)) return { act: 'new', why: `the last card (${prev.status}) is ${Math.floor(ageDays)} days old` };
  return { act: 'skip', why: `the last card (${prev.status}) is ${Math.floor(ageDays)} day(s) old and the bounce has not changed ${BOUNCE_CARD.meaningfulPts}+ point` };
}
/** The bounce % and paused state a card was posted with (from its title and first Issue line). Pure. */
export function readBounceCard(r: { id: string; fields: Record<string, unknown>; createdTime?: string }): BounceCard {
  const title = String(r.fields[DF.title] ?? ''); const issue = String(r.fields[DF.issue] ?? '');
  const m = title.match(/Bounce (\d+(?:\.\d+)?)%/) ?? issue.match(/Bounce (\d+(?:\.\d+)?)%/);
  const paused = /^(PAUSED|Paused)\b/.test(issue) ? true : /^(STILL SENDING|Still sending)\b/.test(issue) ? false : null;
  return { id: r.id, status: String(r.fields[DF.status] ?? ''), bounce: m ? Number(m[1]) : null, paused, created: r.createdTime ?? new Date(0).toISOString(), title };
}
/** The newest bounce card for this EmailBison campaign (any status), or null. One Airtable read. */
export async function lastBounceCard(at: Pick<ReturnType<typeof createAirtableClient>, 'list'>, teamId: number, campaignId: number): Promise<BounceCard | null> {
  const rows = await at.list(DECISIONS, `AND({Action Input}!='',FIND('"campaignId":${campaignId},',{Action Input}))`, [DF.title, DF.status, DF.issue, DF.actionInput], 50);
  const mine = rows.filter((r) => {
    try { const x = JSON.parse(String(r.fields[DF.actionInput] ?? '')); return Number(x?.campaignId) === campaignId && Number(x?.teamId) === teamId; } catch { return false; }
  });
  // Newest first; at the same time an open card first (it is the one Alex still has to answer).
  const open = (r: { fields: Record<string, unknown> }) => (['New', 'Waiting'].includes(String(r.fields[DF.status] ?? '')) ? 1 : 0);
  mine.sort((a, b) => String(b.createdTime ?? '').localeCompare(String(a.createdTime ?? '')) || open(b) - open(a));
  return mine[0] ? readBounceCard(mine[0]) : null;
}
/**
 * The card's first line, in plain words (Alex 2026-11-30: say whether it WAS paused or is STILL SENDING, and why).
 * RULES: over 4% = paused and investigated; the engine pauses only when bounce.check is live (LIVE_STAGES). Pure.
 */
export function pauseLine(paused: boolean, why: string): string {
  if (paused) return 'PAUSED: the engine paused this campaign (bounce over 4% at 35%+ progress = pause and investigate).';
  return `STILL SENDING: not paused${why ? `, because ${why}` : ''}. Pause it in EmailBison if it should stop now.`;
}

/** The recipient mail provider per domain (MX lookup, 8 at a time). Also used by HQ bounce analytics (Batch 3). */
export async function providersFor(domains: string[]): Promise<Map<string, string>> {
  const mx = await mxFor(domains);
  const out = new Map<string, string>();
  for (const d of new Set(domains.filter(Boolean))) { const h = mx.get(d.toLowerCase()) ?? ''; out.set(d, h ? providerOfMx(h) : 'Unknown'); }
  return out;
}
import { CAMPAIGNS_TABLE as CAMPAIGNS, SKIP_BOUNCE_PAUSE, campaignRecordsFor } from '../airtable/campaignLookup.js';

/** The workspace's own key (env, or Airtable on the first call); none = noOwnKeyError. Never switched (2026-12-01). */
function bison(ctx: Parameters<Stage>[0], teamId: number) {
  if (!(teamId > 0)) throw new PermanentError('input.teamId (EmailBison workspace ID) is required');
  return bisonForTeam(ctx.cfg, ctx.cfg.bounceCheckKey, teamId);
}

/** The no-own-key error (providers/emailbison.ts noOwnKeyError). Pure. */
export const isNoOwnKey = (e: unknown): boolean => e instanceof PermanentError && /no own EmailBison key for workspace/i.test(String((e as Error).message));

/**
 * A bounce task filed under a workspace the server has no own key for (old tasks, Riley 2026-12-02): it can't be read
 * there (no switching, ever), so the HQ task is closed with a note instead of failing on every retry. The bounce check
 * queues the campaign again under its real workspace if it is still over 4%.
 */
export const bounceInvestigateStage: Stage = async (ctx) => {
  try { return await investigate(ctx); } catch (e) {
    if (!isNoOwnKey(e)) throw e;
    const i = ctx.job.input as any; const teamId = Number(i.teamId), id = Number(i.campaignId);
    const note = `Closed: no own EmailBison key for workspace ${teamId} on the server, so campaign ${id} can't be read there. If it is still over 4%, the bounce check queues it again under its real workspace.`;
    if (!ctx.dryRun && i.post !== false) await trackClose(ctx.db, bounceTaskKey(teamId, id), note);
    return { message: `${i.name ?? `campaign ${id}`}: skipped (no own key for workspace ${teamId}); task closed`, skipped: 'no_own_key' };
  }
};

const investigate: Stage = async (ctx) => {
  const i = ctx.job.input as any;
  const teamId = Number(i.teamId), id = Number(i.campaignId);
  if (!(id > 0)) throw new PermanentError('input.campaignId is required');
  const b = bison(ctx, teamId);
  const track = !ctx.dryRun && i.post !== false; // a check by hand (no decision posted) is not a task
  const taskKey = bounceTaskKey(teamId, id);
  // Numbers from the bounce check, or read here when run by hand.
  let st = { bounce: Number(i.bounce) || 0, contacted: Number(i.contacted) || 0, bounced: Number(i.bounced) || 0, progress: Number(i.progress) || 0, status: '' };
  if (!st.contacted) {
    const c = (await b.listCampaigns()).map(statsFrom).find((x) => x.id === id);
    if (c) st = { bounce: bounceRate(c), contacted: c.contacted, bounced: c.bounced, progress: c.progress, status: c.status };
  }
  if (!i.name) i.name = `campaign ${id}`;
  const paused = i.paused === undefined ? (st.status ? st.status !== 'active' : false) : i.paused === true;
  // Why it is still sending (bounce.check says: Skip Bounce Pause, or report-only because bounce.check is not live).
  const pauseWhy = paused ? '' : String(i.pauseWhy ?? '') || (i.paused === false ? 'Skip Bounce Pause is ticked on it' : '');
  const posting = !ctx.dryRun && !!ctx.cfg.airtableApiKey && i.post !== false;
  const at = posting ? createAirtableClient({ apiKey: ctx.cfg.airtableApiKey!, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl }) : null;
  // One card per campaign part (2026-11-30): an open card is never doubled; a closed one is posted again only when
  // the bounce changed meaningfully or after the cool-down; a rejected one only when the bounce rose.
  let prevCard: BounceCard | null = null;
  if (at) {
    prevCard = await ctx.step('last-card', () => lastBounceCard(at, teamId, id));
    const v = bounceCardVerdict(prevCard, { bounce: st.bounce, paused });
    if (v.act !== 'new' && prevCard) {
      if (v.act === 'update') {
        await at.update(DECISIONS, prevCard.id, {
          [DF.title]: prevCard.title.replace(/Bounce \d+(?:\.\d+)?%/, `Bounce ${st.bounce}%`).replace(/, (PAUSED|STILL SENDING):/, `, ${paused ? 'PAUSED' : 'STILL SENDING'}:`),
          [DF.issue]: `${pauseLine(paused, pauseWhy)}\nBounce ${st.bounce}% at ${st.progress}% progress (over 4% = pause and investigate)\n${st.bounced} bounced of ${st.contacted} contacted\nUpdated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
        });
      }
      if (track) {
        if (prevCard.status === 'New' || prevCard.status === 'Waiting') await trackTask(ctx.db, { agent: 'Atlas', key: taskKey, title: bounceTitle({ ...i, campaignId: id }), status: 'waiting_alex', note: `Card waiting for your OK (${v.why})`, link: 'decisions/Campaigns', decision: prevCard.id, job: null });
        else await trackClose(ctx.db, taskKey, `No new card: ${v.why}`);
      }
      return { message: `${i.name}: ${v.act === 'update' ? 'numbers updated on the open card' : 'no new card'} (${v.why})`, decisionId: prevCard.id, card: v.act, why: v.why };
    }
  }
  if (track) await trackTask(ctx.db, { agent: 'Atlas', key: taskKey, title: bounceTitle({ ...i, campaignId: id }), client: String(i.workspaceName ?? ''), status: 'in_progress', note: 'Reading the bounce codes, inboxes and mail servers', job: { kind: 'bounce.investigate', recordId: `bounce-investigate:${id}`, input: i }, priority: 'high' });
  const inboxes = await ctx.step('inboxes', () => b.campaignSenderStats(id));
  const ours = new Set(inboxes.map((x) => x.email));
  const senderDomain = new Map(inboxes.map((x) => [String(x.id), String(x.email).split('@')[1]?.toLowerCase() ?? '']));
  const ourDomains = [...new Set([...senderDomain.values()].filter(Boolean))];
  // Alex 2026-11-30: one row per recipient, soft bounces (4xx / Gmail "Delay") out of the hard math, then
  // not found / blacklist (which list, which of our domains) / policy, and the blacklist bounces by receiving mail system.
  const { notices, breakdown } = await ctx.step('notices-v2', async () => { // v2 (2026-11-30): notices + breakdown; a step saved before has the old shape
    const raw = await b.bouncedReplies(id, 5);
    const read = raw.map((r) => readBounce(r, ours));
    const mx = await mxFor(read.map((x) => x.recipient.split('@')[1] ?? ''));
    const prov = (rcpt: string) => { const h = mx.get(rcpt.split('@')[1]?.toLowerCase() ?? '') ?? ''; return h ? providerOfMx(h) : 'Unknown'; };
    const bd = bounceBreakdown(raw.map((r, k) => ({ recipient: read[k].recipient, text: `${r?.subject ?? ''}\n${r?.text_body ?? r?.html_body ?? ''}`, senderDomain: senderDomain.get(read[k].senderId) ?? '' })), ourDomains, mx);
    // The diagnosis counts hard bounces only, one per recipient (the newest hard notice).
    const seen = new Set<string>(), hardOnes: typeof read = [];
    read.forEach((x, k) => {
      if (bd.soft && isSoftNotice(raw[k])) return;
      const key = x.recipient || `#${k}`;
      if (seen.has(key)) return;
      seen.add(key); hardOnes.push(x);
    });
    return { notices: hardOnes.map((x) => ({ ...x, provider: prov(x.recipient) })), breakdown: bd };
  });
  // Step 3 baseline: which mail servers the campaign's leads use (a sample of up to 10 pages of leads).
  const leadProviders = await ctx.step('lead-providers', async () => {
    try {
      const emails = await b.campaignLeadEmailsSample(id, 10);
      const prov = await providersFor(emails.map((e) => e.split('@')[1] ?? ''));
      const m: Record<string, number> = {};
      for (const e of emails) { const p = prov.get(e.split('@')[1] ?? '') ?? 'Unknown'; m[p] = (m[p] ?? 0) + 1; }
      return m;
    } catch { return {}; }
  });
  const d = withBreakdown(diagnose({ ...st, paused }, inboxes, notices, new Map(Object.entries(leadProviders))), breakdown, paused);
  const state = pauseLine(paused, pauseWhy);

  let decisionId = '', autoDone = '';
  if (at) {
    await logActivity(ctx.cfg, { event: `Bounce ${st.bounce}% diagnosed: ${d.headline}`, type: 'Diagnosed', agent: 'Atlas', details: `${d.facts.join('\n')}\n\nFix: ${d.fix}`, bisonCampaignId: id, jobId: ctx.job.id }, at);
    // Automatic fixes (Alex 2026-11-25): rest the accounts causing it, resume; tell Alex. List / copy / gateway fixes stay proposals.
    autoDone = await ctx.step('auto-fix', async () => {
      if (d.cause === 'account' && d.removeSenderIds.length) {
        const rested: string[] = [];
        for (const sid of d.removeSenderIds) {
          const inbox = inboxes.find((x) => x.id === sid);
          const rec = (await at.list(ACCOUNTS, `{Email ID}=${Number(sid)}`, [EA.workspaceId, EA.client, EA.campaigns], 3)).find((r) => Number(r.fields[EA.workspaceId] ?? teamId) === teamId);
          if (rec) await restAccount(ctx, at, { accountRecordId: rec.id, senderId: Number(sid), teamId, email: inbox?.email ?? sid, reason: `Bounce: causing the blocks on ${i.name} (${st.bounce}%)` });
          else await ctx.paid({ callKey: `rest:${sid}:bounce`, provider: 'emailbison', units: 0, scope: 'record', run: async () => { try { await b.setDailyLimit([Number(sid)], 0); } catch { await b.setDailyLimit([Number(sid)], 1); } return 0; }, dryRunResult: () => 0 });
          rested.push(inbox?.email ?? sid);
        }
        const resumed = paused ? ` Campaign ${await resumeAndMark(ctx, b, id)}` : '';
        return `Rested ${rested.join(', ')} for a week (daily limit 0, retested at the next weekly placement test).${resumed}`;
      }
      if (d.cause === 'early' && paused) return `Campaign ${await resumeAndMark(ctx, b, id)}`;
      return '';
    });
    if (autoDone) await logActivity(ctx.cfg, { event: `Fixed automatically: ${d.headline}`, type: 'Fixed', agent: 'Atlas', details: autoDone, bisonCampaignId: id, jobId: ctx.job.id }, at);
    decisionId = await ctx.step('decision', () => at.create(DECISIONS, {
      [DF.title]: `${autoDone ? 'Fixed: ' : ''}Bounce ${st.bounce}% on ${i.name}, ${paused ? 'PAUSED' : 'STILL SENDING'}: ${d.headline}`,
      [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: String(i.workspaceName ?? ''),
      [DF.issue]: `${state}\nBounce ${st.bounce}% at ${st.progress}% progress (over 4% = pause and investigate)\n${st.bounced} bounced of ${st.contacted} contacted`,
      [DF.checked]: d.facts.join('\n'),
      [DF.fix]: autoDone ? `Done automatically: ${autoDone}` : d.fix,
      [DF.details]: `EmailBison campaign ${id}, workspace ${i.workspaceName ?? ''} (${teamId}).\nCause: ${d.cause}.`,
      [DF.action]: autoDone ? 'None' : d.action,
      [DF.actionInput]: JSON.stringify({ teamId, campaignId: id, removeSenderIds: d.removeSenderIds, name: i.name }),
    }));
  }
  if (track) {
    if (autoDone) await trackClose(ctx.db, taskKey, `Fixed: ${autoDone}`);
    else await trackTask(ctx.db, { agent: 'Atlas', key: taskKey, title: bounceTitle({ ...i, campaignId: id }), status: 'waiting_alex', note: `${d.headline}. Fix waiting for your OK`, link: 'decisions/Campaigns', decision: decisionId || null, job: null });
  }
  return { breakdown: { soft: breakdown.soft, hard: breakdown.hard, byClass: breakdown.byClass, lists: breakdown.lists, groups: breakdown.groups, fix: breakdown.fix.kind, group: breakdown.fix.group ?? '' }, message: `${i.name}: ${paused ? 'paused' : 'still sending'}. ${d.headline}. ${autoDone ? `Done automatically: ${autoDone}` : d.fix}${ctx.dryRun || i.post === false ? ' (check only: no decision posted)' : ''}`, cause: d.cause, action: d.action, stopSendingTo: d.stopSendingTo, facts: d.facts, decisionId, paused, ...(prevCard ? { replaces: prevCard.id } : {}) };
};

/**
 * Put Alex's bounce breakdown (2026-11-30) on the diagnosis: the block goes first in what was checked (card and Activity
 * Log), and for a blacklist / reputation problem its fix is the card's fix: exclude the receiving mail system that takes
 * 50%+ of the blacklist bounces (Lead List SEG Rule / SEG Providers), else rest the named domains. An account fix
 * (rested automatically) and "too early" keep their own fix. Pure.
 */
export function withBreakdown<D extends { cause: string; headline: string; facts: string[]; fix: string }>(d: D, bd: Breakdown, paused: boolean): D {
  const facts = [...bd.lines, ...d.facts];
  if (['account', 'early'].includes(d.cause) || (bd.fix.kind !== 'exclude' && bd.fix.kind !== 'rest')) return { ...d, facts };
  const hold = paused ? 'Keep it paused' : 'Pause it first';
  const share = bd.byClass.blacklist ? Math.round(((bd.groups[0]?.n ?? 0) / bd.byClass.blacklist) * 100) : 0;
  const headline = bd.fix.kind === 'exclude' ? `Spam problem: blacklist, ${share}% of those bounces on ${bd.fix.group}` : 'Spam problem: blacklist / reputation on our domains';
  return { ...d, facts, headline, fix: `${hold}. ${bd.fix.text}\nMore from the diagnosis: ${d.fix}` };
}

/** Resume a campaign, confirm it is sending, and tick Skip Bounce Pause (the cumulative bounce % would re-pause it). */
async function resumeAndMark(ctx: Parameters<Stage>[0], b: ReturnType<typeof bison>, id: number): Promise<string> {
  await ctx.paid({ callKey: `bounce-fix-resume:${id}`, provider: 'emailbison', units: 0, run: async () => { await b.resumeCampaign(id); return { resumed: id }; }, dryRunResult: () => ({ resumed: 0 }) });
  const status = await b.campaignStatus(id);
  if (!['active', 'queued', 'launching'].includes(status)) throw new NeedsReviewError(`campaign ${id} did not resume (status ${status}); check it in EmailBison`);
  let ticked = 0;
  if (ctx.cfg.airtableApiKey) {
    const at = createAirtableClient({ apiKey: ctx.cfg.airtableApiKey, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl });
    for (const rec of await campaignRecordsFor(at, id).catch(() => [] as string[])) { await at.update(CAMPAIGNS, rec, { [SKIP_BOUNCE_PAUSE]: true }); ticked++; }
  }
  return `resumed (status ${status}).${ticked ? ' Skip Bounce Pause ticked so the next check does not pause it again; the watch alert still shows.' : ' Tick Skip Bounce Pause on it, or the next bounce check pauses it again.'}`;
}

/** On ✅: remove the named inboxes (campaign must be paused for that) and resume; confirm it is sending. */
export const bounceFixStage: Stage = async (ctx) => {
  const i = ctx.job.input as any;
  const teamId = Number(i.teamId), id = Number(i.campaignId);
  if (!(id > 0)) throw new PermanentError('input.campaignId is required');
  const b = bison(ctx, teamId);
  const remove = (Array.isArray(i.removeSenderIds) ? i.removeSenderIds : []).map(String).filter(Boolean);
  if (ctx.dryRun) return { message: `Dry run: would ${remove.length ? `remove ${remove.length} inbox(es) from ` : ''}and resume campaign ${id}`, dryRun: true };

  if (remove.length) {
    const left = (await b.campaignSenderStats(id)).filter((x) => !remove.includes(x.id));
    if (!left.length) throw new NeedsReviewError('removing those inboxes would leave the campaign with none; nothing changed');
    if ((await b.campaignStatus(id)) !== 'paused') {
      await ctx.paid({ callKey: `bounce-fix-pause:${id}`, provider: 'emailbison', units: 0, run: async () => { await b.pauseCampaign(id); return { paused: id }; }, dryRunResult: () => ({ paused: 0 }) });
    }
    await ctx.paid({ callKey: `bounce-fix-remove:${id}`, provider: 'emailbison', units: 0, run: async () => { await b.removeSenders(id, remove); return { removed: remove.length }; }, dryRunResult: () => ({ removed: 0 }) });
  }
  const done = await resumeAndMark(ctx, b, id);
  await logActivity(ctx.cfg, { event: `Campaign ${remove.length ? 'inboxes removed and ' : ''}resumed`, type: 'Fixed', agent: 'Atlas', details: done, bisonCampaignId: id, jobId: ctx.job.id });
  await trackClose(ctx.db, bounceTaskKey(teamId, id), `Fixed: ${remove.length ? `${remove.length} inbox(es) removed, ` : ''}${done}`);
  return { message: `${i.name ?? `Campaign ${id}`}: ${remove.length ? `${remove.length} inbox(es) removed, ` : ''}${done}` };
};
