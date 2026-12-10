// Ada, the COO (Alex 2026-11-25): one business brief every weekday morning in Slack and HQ — what
// happened, what is waiting on Alex, what to do first. Fridays add the weekly scorecard.
// Round 6 (Alex 2026-11-28: "the brief got short"): each area has its status line AND the detail under
// it again: the oldest decisions by agent, which campaigns to watch / plan / are ending, accounts even
// when zero, a team check per agent, and what each agent did in plain words.
// Read only: Ada changes nothing in Airtable. Everything comes from Airtable (the engine's own source
// of truth), plus HQ's agent task lists: the "Agent work" section lists tasks that are overdue or
// have not moved for 2+ days, and re-queues the engine job behind a stuck one (the only write).
// The brief itself is plain code (exact numbers, no AI guesses); see agents/ada-morning-brief.md.
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createSlackClient } from '../providers/slack.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { EMAILS } from './emailsFields.js';
import { ACTIVITY, canonAgent } from '../activity.js';
import { ACCOUNTS, NOT_CANCELLED_INBOX } from '../stages/accountHealth.js';
import { containerIds } from '../hq/campaignContainers.js';
import { saveReport, slackReports } from '../hq/reports.js';
import { agentWorkLines, checkStaleTasks } from '../hq/agentTasks.js';
import { jobHealth, teamCheck } from '../hq/team.js';
import { AGENT_NAMES } from '../hq/agents.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const ALEX = 'U070Z26377C';

const v = (x: unknown): string => (Array.isArray(x) ? v(x[0]) : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? (x as any).id ?? '') : String(x)).trim();
const num = (x: unknown) => (Number.isFinite(Number(v(x))) ? Number(v(x)) : 0);
const tally = (xs: string[]) => { const m = new Map<string, number>(); for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
const fmt = (pairs: [string, number][], k = 4) => pairs.slice(0, k).map(([a, b]) => `${a} ${b}`).join(', ') + (pairs.length > k ? ', …' : '');
const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** "3 h ago" / "2 days ago" for the oldest waiting decisions. */
const ageOf = (iso: string, now: Date) => { const h = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 3_600_000)); return !Number.isFinite(h) ? '' : h < 48 ? `${h} h` : `${Math.round(h / 24)} days`; };
/** Readable client name: "Brilliant Jewelers / MJJ Inc. (MJJ Brilliant)" → "MJJ Brilliant", "Twenty West Media (Internal)" → "Twenty West". */
export function shortClient(name: string): string {
  let n = String(name ?? '').trim();
  if (/^GLOBALMEDIAGROUP/i.test(n) || /Global Media Group/i.test(n)) return 'GMG / Scroll Stop';
  const paren = /\(([^)]+)\)\s*$/.exec(n);
  if (paren && !/^internal$/i.test(paren[1].trim())) return paren[1].trim();
  n = n.replace(/\s*\(Internal\)\s*$/i, '').replace(/^Client:\s*/i, '').replace(/,?\s+(LTD|LLC|Inc\.?|Ltd\.?)$/i, '').trim();
  n = n.replace(/\bTwenty West Media\b/, 'Twenty West');
  if (n === n.toUpperCase() && /[A-Z]{3}/.test(n)) n = n.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return n || name;
}
/** Campaign name without its "[Client] " prefix, trimmed. */
/** 1️⃣ … 🔟, then "11." (Alex 2026-12-10: "I miss the number emojis for the 1 2 3 4"). Pure. */
export function numberEmoji(n: number): string {
  return ['0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'][n] ?? `${n}.`;
}
/** "Sienna: Sienna: 0 clips…" → "Sienna: 0 clips…": a title that already starts with its agent's name. Pure. */
export const noAgentTwice = (agent: string, title: string) => (agent && title.toLowerCase().startsWith(`${agent.toLowerCase()}: `) ? title.slice(agent.length + 2) : title);
export const shortCampaign = (name: string, n = 38) => short(String(name ?? '').replace(/^\[[^\]]+\]\s*/, '').trim(), n);
const INTERESTED = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];

export interface BriefData {
  now: Date;
  decisions: { title: string; agent: string; created: string; action?: string }[];
  replies: { ws: string; status: string; state: string; sentAt: string; repliedAt: string; bookedAt: string }[];
  campaigns: { name: string; client: string; bounce: number; progress: number; status: string; changed: string; sent?: number }[];
  accounts: { stage: string }[];
  /** Open purchase cards in Decisions (Approve Purchase), not raw queue rows (Alex 2026-12-10: "113 purchases" were cancelled domains). */
  purchases: number;
  activity: { agent: string; type: string; event: string }[];
  clientName: (ws: string) => string;
  /** Friday only: this week vs last week, per client. */
  week?: { client: string; interested: [number, number]; booked: [number, number]; sent: [number, number] }[];
  /** Agent tasks that are overdue or have not moved for 2+ days (HQ), one line each (agentWorkLines). */
  agentWork?: string[];
  /** Team check (RULES 2026-11-25): one line per agent, whether its runs went fine (HQ teamCheck). */
  team?: { agent: string; ok: boolean | null; line: string }[];
  /** Auto-approve (2026-11-30): cards the per-agent toggle approved in the last 24 h, and the toggles on now. */
  autoApproved?: { agent: string; title: string; client: string }[];
  autoOn?: { agent: string; label: string }[];
  /** Top of Alex's to-do (HQ "Do now", replies left out): the Top 5 comes from here when it was read. */
  todo?: string[];
}
/** The active agents (2026-11-24): every one gets a line in "What the agents did", even with nothing logged. */
export const BRIEF_AGENTS = ['Atlas', 'Scout', 'Scribe', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'];
/** A reply or follow-up card: Echo's pile, which Josh works (Alex 2026-12-10: replies never fill the morning brief). Pure. */
export const isReplyCard = (x: { title: string; agent: string }) => x.agent === 'Echo' || /^(Reply|Follow-up|Need your input)/i.test(x.title);

/** "Account rested 7 days: a@b.io" → "Account rested 7 days"; a status ending ("Launch: done") stays. Pure. */
export function briefKind(event: string): string {
  const e = String(event ?? '').replace(/\s+/g, ' ').trim();
  const i = e.lastIndexOf(': ');
  if (i < 0) return e.slice(0, 60);
  const tail = e.slice(i + 2);
  return /^(done|failed|started|skipped|paused|resumed|ok)\b/i.test(tail) ? e.slice(0, 60) : e.slice(0, i).slice(0, 60);
}
const names = (xs: string[], k = 4) => xs.slice(0, k).join('; ') + (xs.length > k ? `; +${xs.length - k} more` : '');

/** The brief text (Slack mrkdwn). Pure, so it is tested with fixed data. */
export function writeBrief(d: BriefData): string {
  const day = d.now.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'short', day: 'numeric' });
  const since = d.now.getTime() - 86_400_000;
  const recent = (iso: string) => Date.parse(iso) >= since;
  const lines = [`*Good morning, ${day}*`];

  // Waiting on Alex: the count, by agent, and the oldest titles (Round 6: the detail is back).
  // Waiting on you = the decisions only Alex can make; replies and follow-ups are Echo's pile for Josh (Alex 2026-12-10).
  const urgent = d.decisions.filter((x) => !isReplyCard(x));
  const replyDecisions = d.decisions.length - urgent.length;
  const bounceDecisions = urgent.filter((x) => /^(Fixed: )?Bounce /i.test(x.title)).length;
  const oldestFirst = [...urgent].sort((a, b) => a.created.localeCompare(b.created));
  const byAgentWaiting = tally(urgent.map((x) => x.agent || 'Other'));
  lines.push(urgent.length
    ? `*Waiting on you:* ${urgent.length} decision${urgent.length === 1 ? '' : 's'}${bounceDecisions || d.purchases ? ` (${[bounceDecisions ? `${bounceDecisions} bounce` : '', d.purchases ? `${d.purchases} purchase card${d.purchases === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')})` : ''}`
    : '*Waiting on you:* nothing');
  // Every waiting decision is listed (Alex 2026-12-10: "it says 13 more … I need to actually see what the 13 more is").
  if (urgent.length) {
    lines.push(`• By agent: ${byAgentWaiting.map(([a, n]) => `${a} ${n}`).join(', ')}`);
    for (const x of oldestFirst) lines.push(`• ${x.agent ? `${x.agent}: ` : ''}${short(noAgentTwice(x.agent, x.title), 90)}${x.created ? ` (${ageOf(x.created, d.now)})` : ''}`);
  }
  // Replies are the inbox's work, not Alex's (Alex 2026-12-10: no "not counted", no person's name in the brief).
  if (replyDecisions) lines.push(`• ${replyDecisions} repl${replyDecisions === 1 ? 'y' : 'ies'} and follow-ups on Echo's pile`);

  // Auto-approve (Alex 2026-11-30): what the toggle approved for Alex in the last 24 h, and which toggles are on.
  if (d.autoApproved?.length || d.autoOn?.length) {
    const n = d.autoApproved?.length ?? 0;
    const on = (d.autoOn ?? []).map((a) => `${a.agent} ${a.label}`).join(', ');
    lines.push(`*Auto-approved (last 24 h):* ${n ? `${n} card${n === 1 ? '' : 's'} (${tally((d.autoApproved ?? []).map((x) => x.agent)).map(([a, k]) => `${a} ${k}`).join(', ')})` : 'nothing'}${on ? ` · on: ${on}` : ''}`);
    for (const x of (d.autoApproved ?? []).slice(0, 5)) lines.push(`• ${x.agent}: ${short(x.title, 90)}${x.client ? ` (${shortClient(x.client)})` : ''}`);
    if (n > 5) lines.push(`• +${n - 5} more on Decisions`);
  }

  // Team update (Alex 2026-12-10: "imagine a real CEO asking for an update from his entire team, but Ada's the one doing
  // that"): one line per agent: how its area is, what it did, anything late. Campaign detail is on Today → Campaigns.
  const newInterested = d.replies.filter((r) => recent(r.repliedAt) && INTERESTED.includes(r.status));
  const booked = d.replies.filter((r) => recent(r.bookedAt));
  const sent = d.replies.filter((r) => recent(r.sentAt));
  const waitingDrafts = d.replies.filter((r) => r.state === 'Needs Approval').length;
  const containers = containerIds(d.campaigns.map((c, i) => ({ id: String(i), name: c.name, group: c.status === 'Active' ? 'live' as const : 'done' as const, sent: c.sent ?? 1 })));
  // 97%+ sent = completed (Alex 2026-12-10), so it is not "sending".
  const active = d.campaigns.filter((c, i) => c.status === 'Active' && !containers.has(String(i)) && c.progress < 0.97);
  const over4 = active.filter((c) => c.bounce > 4);
  const at60 = active.filter((c) => c.progress >= 0.6 && c.progress < 0.95);
  const pausedToday = d.campaigns.filter((c) => c.status === 'Paused' && recent(c.changed));
  const resting = d.accounts.filter((a) => a.stage === 'Resting 7 Days').length;
  const replace = d.accounts.filter((a) => a.stage.startsWith('Replace')).length;
  const all = (pairs: [string, number][]) => pairs.map(([a, b]) => `${a} ${b}`).join(', ');
  const area: Record<string, string> = {
    Atlas: `${active.length} campaign${active.length === 1 ? '' : 's'} sending${over4.length ? ` · ${over4.length} over 4% bounce` : ''}${at60.length ? ` · ${at60.length} past 60% (next campaign due)` : ''}${pausedToday.length ? ` · ${pausedToday.length} paused in the last 24 h` : ''}`,
    Echo: `${newInterested.length} new interested${newInterested.length ? ` (${all(tally(newInterested.map((r) => d.clientName(r.ws))))})` : ''} · ${booked.length} meeting${booked.length === 1 ? '' : 's'} booked${booked.length ? ` (${all(tally(booked.map((r) => d.clientName(r.ws))))})` : ''} · ${sent.length} repl${sent.length === 1 ? 'y' : 'ies'} sent · ${waitingDrafts} draft${waitingDrafts === 1 ? '' : 's'} waiting`,
    Riley: resting || replace ? `${resting} inbox${resting === 1 ? '' : 'es'} resting · ${replace} to replace` : 'inboxes fine (none resting, none to replace)',
    Ledger: d.purchases ? `${d.purchases} purchase card${d.purchases === 1 ? '' : 's'} waiting for you` : 'no purchase waiting',
  };
  const byAgent = tally(d.activity.map((a) => a.agent));
  const agents = [...BRIEF_AGENTS, ...byAgent.map(([a]) => a).filter((a) => !BRIEF_AGENTS.includes(a))];
  lines.push('*Team update*');
  for (const agent of agents) {
    const mine = d.activity.filter((a) => a.agent === agent);
    const failed = mine.filter((a) => a.type === 'Step failed').length;
    const did = !mine.length ? '' : agent === 'Echo' ? `${mine.length} reply step${mine.length === 1 ? '' : 's'}`
      : tally(mine.map((a) => briefKind(a.event) || a.type || 'Step')).map(([k, n]) => (n > 1 ? `${n}× ${k}` : k)).join(', ');
    const t = d.team?.find((x) => x.agent === agent);
    const problem = t?.ok === false ? t.line.replace(/^[✓⚠️·]+\s*/u, '') : '';
    const late = (d.agentWork ?? []).filter((l) => l.startsWith(`• ${agent}: `)).length;
    const parts = [area[agent], did ? `did: ${did}` : '', failed ? `${failed} failed` : '', late ? `${late} task${late === 1 ? '' : 's'} late` : '', problem ? `problem: ${problem}` : ''].filter(Boolean);
    lines.push(`• ${problem || failed ? '⚠️ ' : ''}${agent}: ${parts.length ? parts.join(' · ') : 'nothing to report'}`);
  }

  if (d.week?.length) {
    // "sent" here = replies sent by the inbox agent; "last week" is spelled out (Alex 2026-11-27).
    lines.push('', '*Weekly scorecard (last 7 days, last week = the 7 days before)*');
    for (const w of d.week) lines.push(`• ${w.client}: ${w.interested[0]} interested (last week ${w.interested[1]}), ${w.booked[0]} booked (last week ${w.booked[1]}), ${w.sent[0]} replies sent (last week ${w.sent[1]})`);
  }
  return lines.join('\n');
}

async function gather(at: Pick<AirtableClient, 'list'>, now: Date, weekly: boolean): Promise<BriefData> {
  const days = weekly ? 14 : 2;
  const [decisions, replies, campaigns, accounts, activity, workspaces] = await Promise.all([
    at.list(DECISIONS, `OR({Status}='New',{Status}='Waiting')`, [DF.title, DF.agent, DF.action], 300).catch(() => []),
    at.list(EMAILS, `OR(IS_AFTER({Latest Reply Time},DATEADD(NOW(),-${days},'days')),IS_AFTER({Meeting Booked At},DATEADD(NOW(),-${days},'days')),IS_AFTER({Date of Call Booked},DATEADD(NOW(),-${days},'days')),IS_AFTER({Dulcy Reply Agent Sent At},DATEADD(NOW(),-${days},'days')),{Dulcy Reply Agent State}='Needs Approval')`,
      ['Workspace ID (Bison)', 'Lead Status', 'Dulcy Reply Agent State', 'Dulcy Reply Agent Sent At', 'Latest Reply Time', 'Meeting Booked At', 'Date of Call Booked'], 5000, { byName: true }),
    at.list(CAMPAIGNS, `OR({Campaign Status}='Active',IS_AFTER({Status Last Modified},DATEADD(NOW(),-2,'days')))`, ['Name', 'Client', 'Bounced %', 'Progress', 'Campaign Status', 'Status Last Modified', 'Emails Sent'], 500, { byName: true }),
    at.list(ACCOUNTS, `AND({Spam Protocol Stage}!='',${NOT_CANCELLED_INBOX})`, ['Spam Protocol Stage'], 2000, { byName: true }).catch(() => []),
    at.list(ACTIVITY, `IS_AFTER({When},DATEADD(NOW(),-1,'days'))`, ['Agent', 'Type', 'Event'], 1000, { byName: true }).catch(() => []),
    at.list(WORKSPACES, `{ID}!=''`, ['ID', 'Name'], 200, { byName: true }).catch(() => []),
  ]);
  const names = new Map(workspaces.map((w) => [String(num(w.fields.ID)), v(w.fields.Name)]));
  const byRecord = new Map(workspaces.map((w) => [w.id, v(w.fields.Name)]));
  const clientOf = (x: unknown) => { const id = v(x); return byRecord.get(id) ?? (id.startsWith('rec') ? 'unknown client' : id) ?? 'unknown'; };
  const rows = replies.map((r) => ({ ws: v(r.fields['Workspace ID (Bison)']), status: v(r.fields['Lead Status']), state: v(r.fields['Dulcy Reply Agent State']), sentAt: v(r.fields['Dulcy Reply Agent Sent At']), repliedAt: v(r.fields['Latest Reply Time']), bookedAt: v(r.fields['Meeting Booked At']) || v(r.fields['Date of Call Booked']) }));
  const clientName = (ws: string) => shortClient(names.get(ws) ?? (ws ? `workspace ${ws}` : 'unknown'));
  let week: BriefData['week'];
  if (weekly) {
    const t = now.getTime(), wk = 7 * 86_400_000;
    const span = (iso: string) => { const x = Date.parse(iso); return !Number.isFinite(x) ? -1 : x >= t - wk ? 0 : x >= t - 2 * wk ? 1 : -1; };
    const per = new Map<string, { interested: [number, number]; booked: [number, number]; sent: [number, number] }>();
    for (const r of rows) {
      const c = clientName(r.ws); const e = per.get(c) ?? { interested: [0, 0], booked: [0, 0], sent: [0, 0] };
      const a = span(r.repliedAt); if (a >= 0 && INTERESTED.includes(r.status)) e.interested[a as 0 | 1]++;
      const b = span(r.bookedAt); if (b >= 0) e.booked[b as 0 | 1]++;
      const s = span(r.sentAt); if (s >= 0) e.sent[s as 0 | 1]++;
      per.set(c, e);
    }
    week = [...per.entries()].filter(([, e]) => e.interested[0] + e.interested[1] + e.booked[0] + e.booked[1] + e.sent[0] + e.sent[1] > 0)
      .sort((a, b) => b[1].interested[0] - a[1].interested[0]).map(([client, e]) => ({ client, ...e }));
  }
  return {
    now, clientName, week,
    purchases: decisions.filter((r) => v(r.fields[DF.action]) === 'Approve Purchase').length,
    decisions: decisions.map((r) => ({ title: v(r.fields[DF.title]), agent: canonAgent(v(r.fields[DF.agent])), created: r.createdTime ?? '', action: v(r.fields[DF.action]) })),
    replies: rows,
    campaigns: campaigns.map((c) => ({ name: v(c.fields.Name), client: clientOf(c.fields.Client) || 'unknown', bounce: num(c.fields['Bounced %']), progress: num(c.fields.Progress), status: v(c.fields['Campaign Status']), changed: v(c.fields['Status Last Modified']), sent: num(c.fields['Emails Sent']) })),
    accounts: accounts.map((a) => ({ stage: v(a.fields['Spam Protocol Stage']) })),
    // Engine rows (lead list and campaign steps) count for Atlas, who runs those stages (same as HQ Today).
    activity: activity.map((a) => ({ agent: canonAgent(v(a.fields.Agent)) === 'Engine' ? 'Atlas' : canonAgent(v(a.fields.Agent)), type: v(a.fields.Type), event: v(a.fields.Event) })),
  };
}

/** The top of Alex's to-do ("Do now" in HQ), replies and the deploy line left out: Ada's Top 5. */
export async function briefTodo(db: import('../db/pool.js').Db, at: AirtableClient): Promise<string[]> {
  const owner = (await db.query(`SELECT id, email, name, role FROM hq_users WHERE role='owner' AND NOT disabled ORDER BY id LIMIT 1`)).rows[0];
  if (!owner) return [];
  const { loadNeeds, rankNeeds } = await import('../hq/needs.js');
  const { cachedPendingDecisions } = await import('../hq/decisions.js');
  const decisions = await cachedPendingDecisions(at).catch(() => []);
  const n = await loadNeeds(db, at, owner, { decisions, inboxWaitMs: 0 });
  return rankNeeds(n.items).filter((i) => !['inbox', 'handled', 'deploy'].includes(i.kind) && i.agent !== 'Echo')
    .slice(0, 10).map((i) => `${i.title}${i.todo ? `: ${i.todo}` : ''}`.replace(/\s+/g, ' ').slice(0, 200));
}

export const adaBriefStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const now = new Date();
  const weekly = ctx.job.input.weekly === true || new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' })).getDay() === 5;
  // Ada's daily stale-task check: late or stuck agent tasks; a stuck one with an engine job is
  // re-queued (only when this brief runs live; each job's own LIVE_STAGES switch still applies).
  const stale = await checkStaleTasks(ctx.db, cfg, { now, apply: !ctx.dryRun }).catch(() => null);
  const health = await jobHealth(ctx.db).catch(() => null);
  const team = health ? teamCheck(health, [], now.getTime(), AGENT_NAMES).map((t) => ({ agent: t.agent, ok: t.ok, line: t.line })) : undefined;
  const auto = await import('../hq/autoApprove.js');
  const [autoApproved, autoOn] = await Promise.all([
    auto.autoApprovedSince(ctx.db, new Date(now.getTime() - 86_400_000)).catch(() => []),
    auto.activeAutoApprove(ctx.db, now).catch(() => []),
  ]);
  const todo = await briefTodo(ctx.db, at).catch(() => [] as string[]);
  const text = writeBrief({ ...(await gather(at, now, weekly)), agentWork: stale ? agentWorkLines(stale, 25) : undefined, team, autoApproved, autoOn, todo });
  // Atlas's client-by-client report, written with the brief (Alex 2026-12-10); its failure never stops the brief.
  let clients = '';
  try { const { atlasClientReport } = await import('./atlasDaily.js'); clients = await atlasClientReport(ctx.db, at, now, { dryRun: ctx.dryRun, jobId: ctx.job.id, cfg }); }
  catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'atlas client report failed', err: String((e as Error).message ?? e).slice(0, 200) })); }
  // HQ keeps every brief (Today shows the latest); Slack only while SLACK_REPORTS=on.
  const lines = text.split('\n');
  await saveReport(ctx.db, {
    agent: 'Ada', kind: 'brief', title: lines[0].replace(/\*/g, ''), body: lines.slice(1).join('\n'),
    summary: [lines.find((l) => l.startsWith('*Waiting on you:*')), lines.find((l) => l.startsWith('• Atlas: ') || l.startsWith('• ⚠️ Atlas: '))].filter(Boolean).join('\n'),
    data: { weekly }, dryRun: ctx.dryRun, jobId: ctx.job.id, dedupeKey: `ada:${ctx.job.id}`,
  });
  if (!slackReports(cfg)) return { message: 'Brief saved to HQ (Slack reports off)', text };
  if (ctx.dryRun || !cfg.slackBotToken) return { message: `Brief written (not posted${ctx.dryRun ? ': dry run' : ': no Slack token'})`, text };
  const slack = createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl });
  const to = String(ctx.job.input.channel ?? cfg.adaChannel ?? ALEX);
  const posted = await ctx.paid({ callKey: `ada:${now.toISOString().slice(0, 10)}:${to}`, provider: 'slack', units: 0, run: () => slack.post(to, text), dryRunResult: () => ({ channel: '', ts: '' }) });
  if (clients) await ctx.paid({ callKey: `atlas-clients:${now.toISOString().slice(0, 10)}:${to}`, provider: 'slack', units: 0, run: () => slack.post(to, clients), dryRunResult: () => ({ channel: '', ts: '' }) }).catch(() => null);
  return { message: `Morning brief posted (${weekly ? 'with weekly scorecard' : 'daily'})`, channel: posted.channel, text };
};
