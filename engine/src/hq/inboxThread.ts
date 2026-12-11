// The thread page, full detail (Inbox redevelopment, Alex 2026-11-28: "enough information and detail
// for me to look at any conversation and know exactly what's going on, and make sure the AI reply
// settings work for every specific client the way we want"). On top of threadDetail (inbox.ts):
//   - who sent each of our replies (AI auto, a VA, Alex), from the draft history;
//   - every version of Echo's draft and who changed what (hq_draft_events);
//   - the decision / approval trail (Airtable Decisions for this thread + the HQ presses);
//   - the client's AI replier settings that applied (send mode, confidence, always-review types, tone,
//     length) in one line for the VA and in full for Alex, with the link to edit them;
//   - whether Echo is rewriting it now, and the rewrites left today.
// Read only: the settings are read with replierDetail (the other builder owns how they are stored).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { val } from '../agents/emailsFields.js';
import { draftEvents, draftVersions, recentAsks, type DraftEvent } from './draftHistory.js';
import { sameDraft, UNCHANGED_NOTE } from '../agents/redo.js';
import { replierDetail, replierModeOf, type ReplierMode } from './replier.js';
import { REWRITE_LIMITS, REWRITE_HOUR_MS, QUICK_ASKS } from './inboxRewrite.js';
import type { ThreadMsg } from './thread.js';
import type { threadDetail } from './inbox.js';

type Detail = NonNullable<Awaited<ReturnType<typeof threadDetail>>>;

export interface TrailItem { at: string; who: string; what: string; tone: 'echo' | 'person' | 'sent' | 'skip' | 'fail' | 'plain' }

const norm = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const sameStart = (a: string, b: string) => { const x = norm(a).slice(0, 120), y = norm(b).slice(0, 120); return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x)); };

/**
 * Who sent each of our replies: a press in HQ (Send / Send edited) whose text matches → that person;
 * an Echo draft set to send by itself → "AI auto"; our cold emails → "Campaign". '' = not known
 * (sent before the history was kept, or from EmailBison by hand). Pure.
 */
export function whoSent(timeline: ThreadMsg[], events: DraftEvent[]): (ThreadMsg & { by: string })[] {
  const sends = events.filter((e) => (e.kind === 'sent' || e.kind === 'edit_sent') && e.text.trim());
  const autos = events.filter((e) => e.kind === 'echo_draft' && e.auto && e.text.trim());
  return timeline.map((m) => {
    if (m.who !== 'us') return { ...m, by: '' };
    if (m.kind === 'sequence') return { ...m, by: 'Campaign' };
    const hit = [...sends].reverse().find((e) => sameStart(e.text, m.body));
    if (hit) return { ...m, by: hit.who };
    if (autos.some((e) => sameStart(e.text, m.body))) return { ...m, by: 'AI auto' };
    return { ...m, by: '' };
  });
}

/** Airtable Decisions about this thread (every status), oldest first. */
export async function decisionTrail(at: Pick<HqAirtable, 'list'>, rec: string) {
  const rows = await at.list(DECISIONS, `{Emails Record}='${rec}'`, [DF.title, DF.status, DF.decidedBy, DF.decidedAt, DF.emailsRecord, DF.agent], 20);
  return rows.filter((d) => val(d.fields[DF.emailsRecord]) === rec).map((d) => ({
    id: d.id, title: val(d.fields[DF.title]), status: val(d.fields[DF.status]), by: val(d.fields[DF.decidedBy]), decidedAt: val(d.fields[DF.decidedAt]), created: d.createdTime ?? '',
  })).sort((a, b) => a.created.localeCompare(b.created));
}

/** The decision trail and the HQ presses in one list, oldest first, in plain words. Pure. */
export function trailOf(decisions: Awaited<ReturnType<typeof decisionTrail>>, events: DraftEvent[], sentAt = ''): TrailItem[] {
  const out: TrailItem[] = [];
  let asked = '';
  for (const e of events) {
    if (e.kind === 'rewrite_ask') asked = e.text;
    // A "rewrite" that came back word for word the same (2026-12-01) is not a rewrite.
    if (e.kind === 'rewrite_done' && asked && sameDraft(e.text, asked)) { out.push({ at: e.at, who: 'Echo', what: `Echo couldn't make that change: ${UNCHANGED_NOTE}`, tone: 'fail' }); continue; }
    if (e.kind === 'echo_draft') out.push({ at: e.at, who: 'Echo', what: e.auto ? 'Wrote a draft set to send by itself (client settings)' : 'Wrote a draft', tone: 'echo' });
    else if (e.kind === 'rewrite_ask') out.push({ at: e.at, who: e.who, what: `Asked Echo to rewrite it: "${e.ask}"`, tone: 'person' });
    else if (e.kind === 'rewrite_done') out.push({ at: e.at, who: 'Echo', what: 'Rewrote the draft', tone: 'echo' });
    else if (e.kind === 'rewrite_failed') out.push({ at: e.at, who: 'Echo', what: e.text.replace(/^Not (?:redone|rewritten):\s*/i, 'Could not rewrite it: '), tone: 'fail' });
    else if (e.kind === 'sent') out.push({ at: e.at, who: e.who, what: 'Pressed Send (Echo\'s draft as written)', tone: 'sent' });
    else if (e.kind === 'edit_sent') out.push({ at: e.at, who: e.who, what: 'Sent an edited reply', tone: 'sent' });
    else if (e.kind === 'skipped') out.push({ at: e.at, who: e.who, what: 'Skipped it: nothing was sent', tone: 'skip' });
  }
  const pressed = events.filter((e) => e.kind === 'sent' || e.kind === 'edit_sent' || e.kind === 'skipped');
  for (const d of decisions) {
    if (d.created) out.push({ at: d.created, who: 'Echo', what: `Put it up for approval: ${d.title || 'reply'}`, tone: 'echo' });
    if (d.decidedAt && ['Approved', 'Rejected'].includes(d.status)) {
      // A press in HQ already says it (the same person within 2 minutes): one line, not two.
      const dup = pressed.some((e) => Math.abs(Date.parse(e.at) - Date.parse(d.decidedAt)) < 120_000 && (!d.by || e.by === d.by));
      if (!dup) out.push({ at: d.decidedAt, who: d.by || 'Someone', what: d.status === 'Approved' ? 'Approved it (Decisions)' : 'Rejected it: no reply sent (Decisions)', tone: d.status === 'Approved' ? 'sent' : 'skip' });
    }
  }
  if (sentAt) out.push({ at: sentAt, who: 'Engine', what: 'Sent from our inbox (EmailBison)', tone: 'sent' });
  return out.filter((x) => x.at).sort((a, b) => a.at.localeCompare(b.at));
}

export interface AppliedSettings {
  found: boolean; clientId: string; clientName: string;
  /** The one line under the client name for the VA: "Warm · Brief · Every draft waits for a person · Calendar connected". */
  rulesLine: string;
  mode: ReplierMode | null;
  defaultMode: string; minConfidence: number | null; maxAuto: number | null; alwaysReview: string[]; replyTypes: string[];
  tone: string; length: string; handoff: string; enabled: boolean | null; officeHours: string; calendar: string;
  /** For this draft: Echo's confidence, and why it waits for a person or sent itself. */
  echoConfidence: number | null; why: string; auto: boolean;
  /** This reply type always needs a person (the client's "Always Require Human Review"). */
  thisTypeAlwaysReview: boolean;
}

/** The client's replier settings as they applied to this thread. Pure. */
export function appliedSettings(rep: Awaited<ReturnType<typeof replierDetail>> | null, mode: ReplierMode | null, intent: string, policy: Detail['policy']): AppliedSettings {
  const v = rep?.values ?? null;
  const cal = rep?.summaries?.calendar;
  const connected = !!cal && (cal.status === 'Connected' || cal.jsonStatus === 'connected');
  const calendar = !cal ? 'Calendar unknown' : cal.timesOff ? 'Calendar times off (booking link)' : connected ? 'Calendar connected (two real times)' : 'Calendar not connected (booking link)';
  const sendLine = !mode ? '' : mode.mode === 'off' ? 'AI replier off' : mode.mode === 'auto' ? 'Some replies send by themselves' : mode.mode === 'draft-only' ? 'Drafts only (sender not live)' : 'Every draft waits for a person';
  const rulesLine = v ? [v.tone || 'Tone not set', v.length || 'Length not set', sendLine, v.alwaysReview.length ? `Always a person: ${v.alwaysReview.join(', ')}` : '', calendar].filter(Boolean).join(' · ')
    : 'No AI replier settings for this client: Echo uses the default rules · Every draft waits for a person';
  return {
    found: !!v, clientId: rep?.client.id ?? mode?.clientId ?? '', clientName: rep?.client.name ?? mode?.clientName ?? '', rulesLine, mode,
    defaultMode: v?.defaultMode ?? '', minConfidence: v ? v.minConfidence : null, maxAuto: v ? v.maxAuto : null, alwaysReview: v?.alwaysReview ?? [], replyTypes: v?.replyTypes ?? [],
    tone: v?.tone ?? '', length: v?.length ?? '', handoff: v?.handoff ?? '', enabled: v ? v.enabled : null,
    officeHours: v ? `${v.officeStart} to ${v.officeEnd} ${v.timezone}${v.noWeekends ? ', no weekends' : ''}` : '', calendar,
    echoConfidence: policy.confidence, why: policy.why, auto: policy.auto, thisTypeAlwaysReview: !!v && !!intent && v.alwaysReview.includes(intent),
  };
}

/** Everything the thread page adds to threadDetail, for one person. */
export async function threadExtras(c: { at: HqAirtable; db: Db; cfg: Config }, t: Detail, user: HqUser) {
  const id = t.row.id;
  const owner = user.role === 'owner';
  const [events, decisions, rep, active, asksToday, asksHour] = await Promise.all([
    draftEvents(c.db, id),
    decisionTrail(c.at, id).catch(() => [] as Awaited<ReturnType<typeof decisionTrail>>),
    /^rec[A-Za-z0-9]{14}$/.test(t.row.wsRec) ? replierDetail({ at: c.at, db: c.db, cfg: c.cfg }, t.row.wsRec, owner).catch(() => null) : Promise.resolve(null),
    c.db.query(`SELECT id, dry_run FROM jobs WHERE record_id = $1 AND kind IN ('sean.draft','sean.followup') AND status IN ('queued','running') ORDER BY id DESC LIMIT 1`, [id]),
    recentAsks(c.db, { rec: id, ms: 86_400_000 }),
    recentAsks(c.db, { by: user.name, ms: REWRITE_HOUR_MS }),
  ]);
  const engine = { senderLive: c.cfg.replySenderOn && (!c.cfg.dryRun || c.cfg.liveStages.includes('reply.send')), autoOn: c.cfg.seanAutoSendOn };
  const mode: ReplierMode | null = rep ? { ...replierModeOf(rep.found, rep.values, rep.summaries, engine), clientId: rep.client.id, clientName: rep.client.name } : null;
  const stage = t.row.kind === 'followup' ? 'sean.followup' : 'sean.draft';
  const lastAsk = [...events].reverse().find((e) => e.kind === 'rewrite_ask') ?? null;
  const lastOutcome = lastAsk ? events.find((e) => e.id > lastAsk.id && (e.kind === 'rewrite_done' || e.kind === 'rewrite_failed')) ?? null : null;
  // 2026-12-01: a "done" whose text equals the draft the person asked about changed nothing: shown as "couldn't make that change".
  const unchanged = !!lastAsk && lastOutcome?.kind === 'rewrite_done' && !!lastAsk.text && sameDraft(lastOutcome.text, lastAsk.text);
  const timeline = whoSent(t.timeline, events);
  // Our inbox for this thread: the sender of our latest reply, else of our cold email.
  const ours = [...timeline].reverse().find((m) => m.who === 'us' && m.email && m.kind !== 'sequence') ?? [...timeline].reverse().find((m) => m.who === 'us' && m.email);
  return {
    timeline,
    versions: draftVersions(events, t.draft),
    trail: trailOf(decisions, events, t.row.state === 'Sent' || t.row.tab === 'waiting' ? t.sentAt : ''),
    settings: appliedSettings(rep, mode, t.row.intent, t.policy),
    replier: mode,
    ourInbox: ours ? { name: ours.name, email: ours.email } : null,
    rewrite: {
      busy: active.rows.length > 0, busyDryRun: active.rows[0]?.dry_run === true,
      live: !c.cfg.dryRun || c.cfg.liveStages.includes(stage),
      left: Math.max(0, REWRITE_LIMITS.perThreadPerDay - asksToday),
      // Alex 2026-11-28: 5 per conversation per day and 30 per person per hour.
      leftThisHour: Math.max(0, REWRITE_LIMITS.perPersonPerHour - asksHour), perDay: REWRITE_LIMITS.perThreadPerDay, perHour: REWRITE_LIMITS.perPersonPerHour,
      last: lastAsk ? { ask: lastAsk.ask, by: lastAsk.who, at: lastAsk.at, outcome: lastOutcome ? (lastOutcome.kind === 'rewrite_done' && !unchanged ? 'done' : 'failed') : (active.rows.length ? 'working' : 'unknown'), note: unchanged ? UNCHANGED_NOTE : lastOutcome?.kind === 'rewrite_failed' ? lastOutcome.text : '' } : null,
      quick: Object.entries(QUICK_ASKS).map(([key, q]) => ({ key, label: q.label })),
    },
  };
}
