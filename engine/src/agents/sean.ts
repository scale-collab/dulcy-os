// Echo, the inbox agent (draft mode, Alex 2026-11-24). Every SEAN_EVERY_MIN minutes:
// find interested replies waiting on Dulcy (not client-handled), draft each answer with Claude
// in Alex's voice from the repo's rules, Echo's skill, the client's own file, that client's real
// threads that booked a meeting, the replies Alex approved before, and what people changed in its drafts in
// HQ (edits and rewrite notes, echoLessons.ts). The draft lands on the
// reply's own Airtable row (Reply Queue: Approve / Send Edited) and in Slack (✅ = the same Approve).
// Nothing is sent from here; the reply sender sends after approval.
// Catch-up (Alex 2026-11-28): each run (every event and the at-least-hourly sweep) drafts every reply of the last
// 14 days that has no draft yet, longest waiting first; a reply that fails is tried again next run, and after 3
// failed runs Echo stops, the Inbox says "Echo couldn't draft: <reason>" and Riley is told (echoCatchUp.ts).
import { z } from 'zod';
import type { Stage } from '../stages/index.js';
import { PermanentError, RetryableError } from '../errors.js';
import { ECHO_MAX_TRIES, ReplyProblem, clearFailure, gaveUpKeys, hasDraftFor, isTransient, reasonOf, recordFailure, takeUnreported } from './echoCatchUp.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createClaude } from '../providers/claude.js';
import { recordEchoUsage } from '../hq/replyCost.js';
import { EMAILS, EF, RA, INTENTS, SETTINGS, REPLY_LEARNING, waitingFormula, extraTypeOf, val, wsRecordOf } from './emailsFields.js';
import { clientFileFor, readKnowledge } from './knowledge.js';
import { openTimes, pickTwo, fmtSlot, fmtOffer, freeSlots, rememberOffered, offeredTo, safeTz } from './calendar.js';
import { formatMeetingTime } from '../hq/replierMore.js';
import { clientDocsFor } from '../hq/clientDocsAgent.js';
import { alertClient, sameDayToClient, wantsSameDay } from './sameDayAlert.js';
import { onStopList } from './stopList.js';
import { laterPlan, scheduleLaterFields, isLater, laterChoice, type LaterType } from './laterFollowup.js';
import { prospectTimeZone, type ProspectZone } from './prospectTz.js';
import { bisonFor } from '../providers/emailbison.js';
import { pickSlot, planBooking, confirmationText, manualText, fallbackText, bookingKey, askReconnect, utcToZoned, fmtBooked, type Plan, type BookingPolicy } from './booking.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { loadSettings, parseSettings, settingsBlock, blockedBy, typeAllowed, autoSendDecision, extraTypeOn, type ClientSettings } from './settings.js';
import { loadOnboardingKnowledge, onboardingBlock } from './onboardingKnowledge.js';
import { logActivity } from '../activity.js';
import { findPlaceholders } from './placeholders.js';
import { redoOf, redoKey, redoProblem, redoInstruction, redoTitle, pendingDecisionFor, askOf, askTag, redoDone, askWantsTimes, NO_TIMES_NOTE, sameDraft, UNCHANGED_NOTE } from './redo.js';
import { recordDraftEvent } from '../hq/draftHistory.js';
import { trackTask } from '../hq/agentTasks.js';
import { queueUrgent, readyToSign } from '../hq/urgentQueue.js';
import { lessonsBlock, recentLessons } from './echoLessons.js';
import type { Db } from '../db/pool.js';
import { alexVoice } from './alexVoice.js';
import { draftProblems, rulesFixInstruction } from './draftRules.js';
import { rulesFor } from './rulesDigest.js';

export const DraftSchema = z.object({
  action: z.enum(['reply', 'skip', 'ask_alex']),
  intent: z.enum(INTENTS),
  reason: z.string(),
  they_said: z.string(),
  draft: z.string(),
  question_for_alex: z.string(),
  confidence: z.number().min(0).max(100).default(0),
  follow_up_on: z.string().default(''),
  /** Booking (Alex 2026-11-27): did the prospect pick one specific time? The engine checks and books it. */
  time_choice: z.enum(['none', 'accepts_offered', 'proposes_time', 'vague']).default('none'),
  /** The picked time as YYYY-MM-DDTHH:MM in the client's time zone, or empty. */
  chosen_time: z.string().default(''),
  /** Urgent call (Alex 2026-11-29): the prospect says they're ready to sign / start / onboard, or asks for the contract. Conservative. */
  ready_to_sign: z.boolean().default(false),
  /** Delegated replies (2026-12-01): the email address of the person the prospect pointed us to, when the message gives it. */
  referred_email: z.string().default(''),
  /** Same-day call (2026-12-01): the latest message plainly asks to talk TODAY. The client is told at once. Conservative. */
  same_day_call: z.boolean().default(false),
});
export type Draft = z.infer<typeof DraftSchema>;

export const SEAN_BRIEF = `You are Echo, Dulcy's inbox manager. Dulcy is a cold email agency run by Alex. You answer prospects who replied to a cold email campaign, for Dulcy itself or for one of Dulcy's clients (the client file below says whose campaign it is and what is true about them). Your one job: move an interested reply to a booked call, the way Alex would.

Decide one action:
- "reply": the thread needs an answer from us now. Write the full email body in "draft".
- "skip": no answer is needed (auto-reply, bounce, unsubscribe or stop, already booked, wrong person with no referral, or the latest message is from our side; "not interested" too, unless this client's settings below turn on a reply for that type). Leave "draft" empty.
- Out of office (Alex 2026-12-01): ALWAYS "skip", never a reply, never a "no rush" note. Put their return date in "follow_up_on" (YYYY-MM-DD) when the message gives one ("out until January 1" = the first of January); the engine schedules one follow-up for the day after.
- "Check back later" from a real person (intent "Check Back Later": "slammed until the holidays", "not now, try me in 3 months", "after the new year works") (Alex 2026-12-08: "it shouldn't be a check back in, it should be answer this guy now"): "reply" now. One short line that respects their timing, then try to book the call for AFTER the time they named: offer two times from the times below only if they fall after that date; otherwise name a specific day or week right after it ("Tuesday, January 6?" / "the week of January 5") and ask which time that week works (or the booking link when no times are given). Never push for a call before their date. Also put that date in "follow_up_on" (YYYY-MM-DD, worked out from "Now"): if they don't answer, the next follow-up waits until then. Only an automatic out-of-office message is "Out of Office" (below), never this.
- Referred (they point us to someone else): when this client's settings below say delegated replies are on, "reply": thank them in one line and say we'll reach out to that person (the engine copies them on the reply); put that person's email address in "referred_email" when the message gives it. When delegated replies are off, "skip".
- "ask_alex": an answer is needed but you are missing a fact, link or file you must not invent (a price that is not in the client file, a guarantee, a custom term, a video or case-study link you were not given, something only the client can confirm). Put the exact question in "question_for_alex" and write your best draft without that fact (a person adds it before sending).
Also classify the latest prospect message as one "intent".

How Alex writes (follow it exactly):
- Plain, direct, warm, human. Short, never a wall of text, but never vague. No corporate filler, no "I hope this finds you well", no "circling back", no "just bumping this", no exclamation-mark enthusiasm.
- Answer what they actually asked first, with specifics, then one clear next step. Alex's biggest worry with AI replies is that they are bland and don't really answer the question: never answer with a generic line ("we help businesses like yours grow", "it depends on your needs", "happy to explain on a call"). Use the concrete facts this client shared (client file, the replier's instructions and FAQ, the onboarding form answers, the client's documents and case studies, the approved links): what exactly they do, how it works, who it is for, how long it takes, a real result from their case studies when it fits. If they asked two things, answer both. If the client's knowledge truly does not have the answer, do not pad: use "ask_alex" with the exact question.
- The next step is a call. Offer the two specific dated times when times are given below (never a booking link then, unless the prospect asked for a link). Only when no times are given, use the client's booking link if one is given below; if neither, ask what their week looks like. Never invent times or links.
- Objections are handled, never accepted at face value: "I need to think about it" gets a genuine "what's the part you're weighing?"-style question, never "sure, take your time". Price questions: answer only with prices the client file approves; otherwise ask_alex. Never promise results, guarantees, case studies or numbers that are not in the client file. Never reuse one client's facts for another.
- Greet by first name when you know it. No signature block or sign-off name (the inbox adds it). Plain text, no markdown, no links unless it is the approved booking link.
- Never write a placeholder of any kind: no [link], [video link for …], [Your name], [GAP: …], {{first_name}}, {FIRST_NAME} or <insert …>. Every draft must be ready to send exactly as written. If something you need is missing, use "ask_alex" and ask for it in "question_for_alex" instead.
- If the prospect asked to stop or unsubscribe anywhere in the latest message, the action is "skip".
- Real examples follow: this client's threads that reached a booked meeting, and replies Alex approved. Copy how they move to a call, not their facts.

When the prospect agrees a time (Dulcy books it for them):
- "time_choice": "accepts_offered" when the latest message accepts one specific time we offered (e.g. "Wednesday at 5 works"); "proposes_time" when they give their own specific day and hour; "vague" when they want a call but name no exact day and hour ("sometime next week", "Tuesday works" with no hour, "afternoons are good"); otherwise "none".
- Times are written in the PROSPECT's time zone (given below as "The prospect's time zone"; when unknown it is the client's). Write every time in your draft exactly as the "Times to offer" give them, with their zone label.
- For accepts_offered and proposes_time, put that exact time in "chosen_time" as YYYY-MM-DDTHH:MM in the prospect's time zone (given below), working the date out from "Now" and the times we offered before. If they name another time zone, convert it to the prospect's. If you cannot tell the exact day and hour, use "vague".
- For accepts_offered and proposes_time, write "draft" as if that time has just been taken: one short "that time just got taken" line and the two "Times to offer" below. The engine checks the client's calendar live; if the time is open it books it and sends its own short confirmation instead of your draft.
- For "vague", offer the two "Times to offer" (never book a time they did not name).

Same day: "same_day_call" is true ONLY when the latest prospect message plainly asks to talk today ("can you call me today", "free this afternoon?", "call me ASAP"). A call some other day, or no call, is false.

Ready to sign (Alex gets a phone call, so be strict): "ready_to_sign" is true ONLY when the latest prospect message plainly says they want to buy now: they are ready to sign, want to start or be onboarded, ask for the contract, agreement, invoice or payment link, or ask where to sign or how to pay. Interest, a call request, a time pick, a question (price included), "sounds good", "let's talk" or "send more info" are false. When unsure, false.

Fill every field: "reason" (one line: why this action), "they_said" (one line: what the prospect said), "draft" (email body or empty), "question_for_alex" (or empty), "follow_up_on" (YYYY-MM-DD or empty), "confidence" (0-100: how sure you are this exact draft is right to send with no person checking it; under 90 if anything is uncertain).`;

export function trimHistory(h: string, max = 6000): string {
  return h.length <= max ? h : `[earlier messages cut]\n${h.slice(-max)}`;
}

/**
 * This client's real threads that reached a booked meeting, plus replies a person approved (newest first), plus what
 * people changed in Echo's drafts in HQ lately (edits and rewrite notes, round 9). `db` omitted = no HQ lessons.
 */
export async function realExamples(at: Pick<AirtableClient, 'list'>, ws: number, wsRec: string, db?: Db): Promise<string> {
  const parts: string[] = [];
  const shownRecs = new Set<string>();
  try {
    const booked = await at.list(EMAILS, `AND({Workspace ID (Bison)}='${ws}',OR({Pipeline Stage}='Booked Meeting',{Pipeline Stage}='Completed Meeting',{Pipeline Stage}='Closed Deal'))`,
      [EF.history], 6, { sortField: 'Latest Reply Time', sortDesc: true });
    booked.forEach((r, i) => parts.push(`## Thread that booked a meeting ${i + 1}\n${trimHistory(val(r.fields[EF.history]), 2500)}`));
  } catch { /* examples are a bonus, never a blocker */ }
  try {
    if (wsRec) {
      // Newest first (round 9): Airtable returns rows oldest first without a sort, so Echo only ever saw the first 8.
      // The last 120 days (at most 100 rows), sorted by when each row was made, then the newest 8.
      const rows = await at.list(REPLY_LEARNING, `AND({Review Status}='Approved',{Workspace Record ID}='${wsRec}',IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-120,'days')))`, ['Prospect Message', 'AI Draft', 'Approved Reply', 'Email Record ID'], 100, { byName: true });
      const approved = newestFirst(rows).slice(0, 8);
      for (const r of approved) if (val(r.fields['Email Record ID'])) shownRecs.add(val(r.fields['Email Record ID']));
      approved.forEach((r, i) => parts.push(`## Reply Alex approved ${i + 1}\nProspect: ${val(r.fields['Prospect Message']).slice(0, 800)}\nSent: ${val(r.fields['Approved Reply']).slice(0, 800)}${val(r.fields['AI Draft']) && val(r.fields['AI Draft']) !== val(r.fields['Approved Reply']) ? `\n(Draft before Alex's edit: ${val(r.fields['AI Draft']).slice(0, 500)})` : ''}`));
    }
  } catch { /* same */ }
  let lessons = '';
  try { if (db && wsRec) lessons = lessonsBlock(await recentLessons(db, wsRec), shownRecs); } catch { /* same */ }
  return [parts.length ? `# Real examples for this client\n${parts.join('\n\n')}` : '', lessons].filter(Boolean).join('\n\n');
}

/** Airtable rows newest first by their created time (rows without one keep their order, last). Pure. */
export function newestFirst<T extends { createdTime?: string }>(rows: T[]): T[] {
  return rows.map((r, i) => ({ r, i, t: Date.parse(r.createdTime ?? '') })).sort((a, b) => (Number.isFinite(b.t) ? b.t : -Infinity) - (Number.isFinite(a.t) ? a.t : -Infinity) || a.i - b.i).map((x) => x.r);
}

/** Booking options for a workspace: two live times from the client's connected calendar, else the saved booking link. */
export interface Booking { slots: string[]; tz: string; link: string }

/**
 * The times to offer this prospect (not offered to anyone else lately) and the line for Claude. `showTz` (2026-11-30,
 * Alex: a California prospect gets Pacific times) = the prospect's zone: the slots still come from the client's
 * calendar; only how they are written changes ("Tue 12/2 at 11am PT"). Without it, the client's zone as before.
 */
export async function bookingForDraft(db: Parameters<typeof freeSlots>[0], b: Booking, wsRec: string, emailRecord: string, showTz?: string, prefs?: ClientSettings['timePrefs']): Promise<{ slots: string[]; times: string[]; text: string }> {
  const slots = b.slots.length ? pickTwo(await freeSlots(db, wsRec, b.slots, emailRecord), b.tz) : [];
  // The client's own meeting-time format (Calendar Settings, 2026-12-01: "Wed, 12/2 @ 2:30pm est") when it is on, so the
  // times Echo is given and the style it is told to use are the same (they disagreed before, and the times got lost).
  const custom = (s: string) => (prefs?.customFormat ? formatMeetingTime(prefs, safeTz(showTz || b.tz), s) : '');
  const times = slots.map((s) => custom(s) || (showTz && showTz !== b.tz ? fmtOffer(s, showTz) : fmtSlot(s, b.tz)));
  const text = times.length ? `Times to offer (from the client's own calendar, free and not offered to anyone else${showTz && showTz !== b.tz ? ', written in the prospect\'s time zone' : ''}): ${times.join(' or ')}.`
    : b.link ? `No open calendar time to offer: use this booking link: ${b.link}` : 'No calendar and no booking link for this client: ask what their week looks like.';
  return { slots, times, text };
}

/**
 * The prospect's time zone from the lead (2026-11-30): EmailBison's lead (custom variables, address fields) and the
 * phone on the Emails row (prospectTz.ts). A read that fails is ignored (the client's zone is used). Never throws.
 */
export async function prospectZone(cfg: Parameters<typeof bisonFor>[0] & { bounceCheckKey: string }, ws: number, email: string, phone: string): Promise<ProspectZone | null> {
  let lead: Record<string, any> | null = null;
  if (email && ws > 0) { try { lead = await bisonFor(cfg, cfg.bounceCheckKey, ws).leadByEmail(email); } catch { lead = null; } }
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(lead ?? {})) if (!['custom_variables', 'notes', 'email', 'first_name', 'last_name', 'title', 'company'].includes(k)) fields[k] = v;
  return prospectTimeZone({ vars: Array.isArray(lead?.custom_variables) ? lead!.custom_variables : undefined, fields, phone: phone || String(lead?.phone ?? '') });
}

/** Booking options for a workspace from its settings: live slots from the client's connected calendar, else the saved booking link. */
export async function bookingFor(cfg: Parameters<typeof openTimes>[0], st: ClientSettings, wsRec: string): Promise<Booking> {
  const open = st.disableTimes ? null : await openTimes(cfg, wsRec);
  // The calendar's own zone; when it gives none (Calendly, 2026-12-01 "tz ?"), the client's office time zone from the
  // replier settings, else New York.
  return { slots: open?.slots ?? [], tz: safeTz(open?.timezone, st.found ? st.office.tz : 'America/New_York'), link: st.disableLinks ? '' : st.calendarLink };
}

/** The client's own documents (portal uploads and the Documents table: case studies, proof, scripts) for Echo. Pure. */
export function docsBlock(text: string): string {
  return text.trim() ? `# Documents and case studies this client shared (their own facts: use the specifics that answer the prospect's question; never stretch them)\n${text.trim().slice(0, 16_000)}` : '';
}

/** Only the named sections (## / ### headings) of a markdown file, in file order. */
export function sections(md: string, keep: RegExp): string {
  const parts = md.split(/\n(?=#{2,3} )/);
  return parts.filter((p) => keep.test(p.split('\n')[0])).join('\n');
}

/**
 * The knowledge every Echo call shares, first replies and follow-ups alike (cached once by Claude,
 * Alex 2026-11-25: best replies, no paying to reload what a reply never uses). Focused on email
 * replies: skill, playbooks, real reply data, creator methods, rules, promise contract, and only the
 * sales-method parts a reply needs (beliefs, objections, follow-up). The call-only parts of the sales
 * course and the old Drive SOP notes are left out. The brief (first reply vs follow-up) is a separate
 * cached block after this one.
 */
export function sharedKnowledge(dir: string): string {
  const closers = sections(readKnowledge(dir, 'skills/cole-sales-closing/references/closers-methods.md'), /^#{2,3} (2\.1|2\.6|2\.7)\b/);
  return [
    // Talk like Alex (2026-11-30): every reply and follow-up draft sounds like Alex.
    alexVoice(dir),
    `# Echo skill\n${readKnowledge(dir, 'skills/echo-reply-handling/SKILL.md')}`,
    `# Reply decisions\n${readKnowledge(dir, 'skills/echo-reply-handling/references/reply-decision.md')}\n${readKnowledge(dir, 'skills/echo-reply-handling/references/decision-playbook.md')}`,
    `# What worked before (real reply data)\n${readKnowledge(dir, 'skills/echo-reply-handling/references/historical-patterns.md')}`,
    `# Methods from the creators we follow\n${readKnowledge(dir, 'skills/echo-reply-handling/references/creator-methods.md')}`,
    `# Sales method: beliefs, objections, follow-up\n${closers}`,
    `# Standing rules (newest wins)\n${rulesFor(dir, 'Echo')}\n${readKnowledge(dir, 'rules/client-promise-contract.md')}`,
  ].join('\n\n---\n\n');
}

export const seanDraftStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const days = Number(ctx.job.input.days ?? cfg.seanDays) || 14;
  const max = Number(ctx.job.input.max ?? cfg.seanMaxPerRun) || 20;

  // State, draft and updated-at: the catch-up never drafts a reply whose row already holds a draft for it.
  const read = [...Object.values(EF), RA.clients, RA.wsRecord, RA.policy, RA.intent, RA.state, RA.draft, RA.updatedAt];
  // "Have Echo redo it" (HQ): this one pending draft only, drafted again with two times.
  const redo = redoOf(ctx.job.input);
  // "Ask Echo to rewrite" (HQ Inbox): the person's request for this one draft ('' = the older link redo).
  const ask = redo ? askOf(ctx.job.input) : '';
  const jobId = Number(ctx.job.id) || null;
  let recs: Awaited<ReturnType<typeof at.list>>, todo: typeof recs;
  let existing = 0, gaveUpCount = 0;
  if (redo) {
    const one = await at.get(EMAILS, redo, [...read, RA.state, RA.humanAction, RA.draft, RA.updatedAt, RA.ownership]);
    const why = one ? redoProblem(one.fields, 'reply') : 'the thread is gone';
    if (why) { await redoDone(ctx.db, redo, `Not redone: ${why}`, { ask, jobId }); return { message: `Redo not done: ${why}`, redo, drafted: 0 }; }
    recs = [one!]; todo = recs;
  } else {
    // Interested-type replies first; out-of-office / not-interested ones after (drafted only where the client turns them on).
    const main = await at.list(EMAILS, waitingFormula(days), read, 200);
    const seen = new Set(main.map((r) => r.id));
    recs = [...main, ...(await at.list(EMAILS, waitingFormula(days, true), read, 200)).filter((r) => !seen.has(r.id))];
    // Catch-up (Alex 2026-11-28): every reply of the window with no draft yet, the longest waiting first. Not again:
    // one Echo handled (its run log), one whose row already has a draft for this message, one Echo gave up on (3 tries).
    const done = new Set((await ctx.db.query(`SELECT email_record || '|' || reply_at AS k FROM sean_drafts WHERE action <> 'dry_run'`)).rows.map((r: any) => String(r.k)));
    const gaveUp = await gaveUpKeys(ctx.db);
    const open = recs.filter((r) => !done.has(`${r.id}|${val(r.fields[EF.latestReplyAt])}`) && !gaveUp.has(`${r.id}|${val(r.fields[EF.latestReplyAt])}`));
    existing = open.filter((r) => hasDraftFor(r.fields, val(r.fields[EF.latestReplyAt]))).length;
    gaveUpCount = recs.filter((r) => gaveUp.has(`${r.id}|${val(r.fields[EF.latestReplyAt])}`)).length;
    todo = open.filter((r) => !hasDraftFor(r.fields, val(r.fields[EF.latestReplyAt])))
      .sort((a, b) => val(a.fields[EF.latestReplyAt]).localeCompare(val(b.fields[EF.latestReplyAt]))).slice(0, max);
  }
  const already = `${existing ? `; ${existing} already had a draft` : ''}${gaveUpCount ? `; ${gaveUpCount} Echo gave up on (3 tries: shown in the Inbox)` : ''}`;
  if (!todo.length) return { message: `${recs.length} waiting replies, none new${already}`, waiting: recs.length, drafted: 0, existing, gaveUp: gaveUpCount };

  const dir = cfg.knowledgeDir;
  const shared = sharedKnowledge(dir);

  // Echo's AI cost per reply (Alex 2026-11-29): the tokens of every draft call are kept (hq/replyCost.ts).
  const claude = ctx.dryRun ? null : createClaude({ tag: { agent: 'Echo', job: 'reply drafts' }, apiKey: cfg.anthropicApiKey, model: cfg.echoModel, baseURL: cfg.anthropicBaseUrl, onUsage: (u) => recordEchoUsage(ctx.db, redo ? 'redo' : 'reply', ctx.job.id, u) });
  const perClient = new Map<string, { block: string; booking: Booking; settings: ClientSettings }>();
  const counts = { reply: 0, skip: 0, ask_alex: 0, auto: 0, noClientFile: 0, clientOff: 0, typeOff: 0, failed: 0, gaveUp: 0, scheduled: 0 };
  // Out of office / check back later (Alex 2026-12-01): no reply, ONE follow-up on the right day (laterFollowup.ts).
  // The client's Follow-up later choice (Alex 2026-12-02): Skip = no later message is scheduled; Draft / Auto-send arm it.
  const scheduleLater = async (r: (typeof todo)[number], type: LaterType, logKey: string, settings: ClientSettings, o: { followUpOn?: string; intent?: string; reason?: string; theySaid?: string } = {}) => {
    const f = r.fields;
    if (laterChoice(settings, type) === 'skip') {
      const why = `${type}: no reply and no later message (AI replier → Follow-up later: Skip)`;
      if (!ctx.dryRun) await at.update(EMAILS, r.id, { [RA.state]: 'Skipped', [RA.draft]: '', [RA.humanAction]: 'None', [RA.followupType]: 'None', [RA.dueAt]: null, [RA.intent]: o.intent || type, [RA.seanReason]: why, [RA.updatedAt]: new Date().toISOString(), ...(wsRecordOf(f) ? { [RA.wsRecord]: wsRecordOf(f) } : {}) });
      await ctx.db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (email_record, reply_at) DO UPDATE SET action = EXCLUDED.action, reason = EXCLUDED.reason WHERE sean_drafts.action = 'dry_run'`,
        [r.id, logKey, ctx.dryRun ? 'dry_run' : 'skip', why]);
      counts.skip++;
      return;
    }
    const plan = laterPlan({ type, text: val(f[EF.latestReply]), followUpOn: o.followUpOn });
    if (!ctx.dryRun) await at.update(EMAILS, r.id, { ...scheduleLaterFields(type, plan, { ...o, replyAt: val(f[EF.latestReplyAt]) }), ...(wsRecordOf(f) ? { [RA.wsRecord]: wsRecordOf(f) } : {}) });
    await ctx.db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (email_record, reply_at) DO UPDATE SET action = EXCLUDED.action, reason = EXCLUDED.reason WHERE sean_drafts.action = 'dry_run'`,
      [r.id, logKey, ctx.dryRun ? 'dry_run' : 'scheduled', plan.label]);
    counts.scheduled++;
  };

  // One reply at a time; in a normal run one failing reply never stops the others (Echo catch-up, Alex 2026-11-28).
  const draftOne = async (r: (typeof todo)[number]): Promise<void> => {
    const f = r.fields;
    const replyAt = val(f[EF.latestReplyAt]);
    // A redo is logged under its own key, so the normal run's "already drafted" list is unchanged.
    const logKey = redo ? `redo:${replyAt}:${val(f[RA.updatedAt])}` : replyAt;
    const ws = Number(val(f[EF.workspace]));
    const wsRec = wsRecordOf(f);
    const client = clientFileFor(dir, ws);
    if (!client) {
      if (redo) { counts.noClientFile++; await redoDone(ctx.db, redo, 'Not redone: no client file for this workspace', { ask, jobId }); return; }
      // A try that fails for this reply (after 3 runs: "Echo couldn't draft: …" in the Inbox, and Riley is told).
      throw new ReplyProblem(`no client file for workspace ${ws || '(none)'}: add it under clients/ with its workspace ID`);
    }
    if (!perClient.has(String(ws))) {
      const settings = ctx.dryRun ? parseSettings(null) : await loadSettings(at, wsRec);
      perClient.set(String(ws), {
        block: [`# Client file: ${client.name}\n${client.text}`, settingsBlock(settings, 'reply'), ctx.dryRun ? '' : onboardingBlock(await loadOnboardingKnowledge(at, wsRec)), ctx.dryRun ? '' : docsBlock(await clientDocsFor(ctx.db, cfg, at, wsRec)), ctx.dryRun ? '' : await realExamples(at, ws, wsRec, ctx.db)].filter(Boolean).join('\n\n'),
        booking: ctx.dryRun ? { slots: [], tz: 'America/New_York', link: '' } : await bookingFor(cfg, settings, wsRec),
        settings,
      });
    }
    const { block, booking, settings } = perClient.get(String(ws))!;
    // The client's own controls in the Inbox Manager: switched off, or the client answers its own replies.
    const extra = extraTypeOf(f);
    const later: LaterType | '' = extra === 'Out of Office' || extra === 'Check Back Later' ? extra : '';
    const blocked = blockedBy(settings, { weReplied: !!val(f[RA.sentAt]) })
      || (extra && !later && !extraTypeOn(settings, extra) ? `${extra} replies are not answered for this client (Inbox Manager settings)` : '');
    if (blocked) {
      await ctx.db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [r.id, logKey, ctx.dryRun ? 'dry_run' : 'client_off', blocked]);
      if (redo) await redoDone(ctx.db, redo, `Not redone: ${blocked}`, { ask, jobId });
      if (extra && !blockedBy(settings, { weReplied: !!val(f[RA.sentAt]) })) counts.typeOff++; else counts.clientOff++;
      return;
    }
    // The client's Google Sheet stop-response list (AI replier → Stop-response list, 2026-12-01): no reply, no follow-up.
    if (!ctx.dryRun && settings.stopList.enabled) {
      const stop = await onStopList(cfg, settings.stopList, val(f[EF.leadEmail]));
      if (stop) {
        await at.update(EMAILS, r.id, { [RA.state]: 'Skipped', [RA.draft]: '', [RA.humanAction]: 'None', [RA.seanReason]: stop, [RA.updatedAt]: new Date().toISOString() });
        await ctx.db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,'skip',$3) ON CONFLICT DO NOTHING`, [r.id, logKey, stop]);
        if (redo) await redoDone(ctx.db, redo, `Not rewritten: ${stop}`, { ask, jobId });
        counts.skip++;
        return;
      }
    }
    // Out of office: never a reply; the follow-up is scheduled from the message's own date (no Claude call).
    // Check back later from a real person is answered now (Alex 2026-12-08); only out of office skips the draft.
    if (later === 'Out of Office' && !redo) { await scheduleLater(r, later, logKey, settings, { intent: later }); return; }
    const now = new Date().toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' });
    // What "Wednesday at 5 works" refers to: the times already offered to this prospect.
    const tz = booking.tz;
    // The prospect's own time zone (2026-11-30): the times are written in it; unknown = the client's, as before.
    const pz = ctx.dryRun ? null : await prospectZone(cfg, ws, val(f[EF.leadEmail]), val(f[EF.phone]));
    const showTz = pz?.tz ?? tz;
    const offer = await bookingForDraft(ctx.db, booking, wsRec, r.id, showTz, settings.timePrefs);
    // A rewrite that asks for times when the calendar gives none (2026-12-01): said plainly, never a silent same draft.
    if (redo && ask && !ctx.dryRun && askWantsTimes(ask) && offer.times.length < 2) {
      await redoDone(ctx.db, redo, NO_TIMES_NOTE, { ask, jobId });
      counts.skip++;
      return;
    }
    const earlier = await offeredTo(ctx.db, wsRec, r.id);
    const varying = [
      `Now: ${now} ET. The client's time zone is ${tz}; there it is ${utcToZoned(new Date().toISOString(), tz)} (${new Date().toLocaleDateString('en-US', { timeZone: tz, weekday: 'long' })}).`,
      pz ? `The prospect's time zone: ${showTz} (from ${pz.why}); there it is ${utcToZoned(new Date().toISOString(), showTz)} (${new Date().toLocaleDateString('en-US', { timeZone: showTz, weekday: 'long' })}). Write times in it.`
        : `The prospect's time zone: unknown, so use the client's (${tz}).`,
      offer.text,
      earlier.length ? `Times we offered this prospect before (as YYYY-MM-DDTHH:MM in the prospect's time zone): ${earlier.map((s) => `${showTz !== tz ? fmtOffer(s, showTz) : fmtSlot(s, tz)} = ${utcToZoned(s, showTz)}`).join('; ')}.` : '',
    ].filter(Boolean).join('\n');
    const user = [
      `Campaign: ${val(f[EF.campaign])}`,
      `Prospect: ${val(f[EF.leadName])} at ${val(f[EF.company])}`,
      `Subject: ${val(f[EF.subject])}`,
      `Lead status: ${val(f[EF.leadStatus])}`,
      `\nConversation (oldest first, latest at the end):\n${trimHistory(val(f[EF.history]) || val(f[EF.latestReply]))}`,
      `\nLatest message from the prospect:\n${val(f[EF.latestReply])}`,
      ...(redo ? [redoInstruction(val(f[RA.draft]), ask)] : []),
    ].join('\n');

    const d: Draft = await ctx.paid({
      callKey: redo ? `redo:${r.id}:${replyAt}:${val(f[RA.updatedAt])}${askTag(ask)}` : `draft:${r.id}:${replyAt}`, provider: 'anthropic', units: 1,
      run: () => claude!.structured(DraftSchema, [shared, SEAN_BRIEF, block], varying, user),
      dryRunResult: () => ({ action: 'skip', intent: 'Other', reason: 'dry run (Echo drafting is not switched live): Claude not called', they_said: '', draft: '', question_for_alex: '', confidence: 0, follow_up_on: '', time_choice: 'none', chosen_time: '', ready_to_sign: false, referred_email: '', same_day_call: false }),
    });

    // Echo read it as out of office (or a check back later it skips): no reply, the one follow-up is scheduled (2026-12-01).
    if (!redo && isLater(d.intent) && (d.intent === 'Out of Office' || d.action === 'skip')) { await scheduleLater(r, d.intent, logKey, settings, { followUpOn: d.follow_up_on, intent: d.intent, reason: d.reason, theySaid: d.they_said }); return; }
    // Delegated replies (2026-12-01): off = no reply; on = the referred person is copied on the reply, sent in the
    // Delegated class's own mode (auto-send or approval), like any other reply type.
    let referredCc = '';
    if (d.intent === 'Referred' && d.action !== 'skip') {
      if (settings.found && !settings.delegated.enabled) { d.action = 'skip'; d.reason = `Delegated replies are off for this client (AI replier: Email the referred person). ${d.reason}`; }
      else if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(d.referred_email.trim()) && d.referred_email.trim().toLowerCase() !== val(f[EF.leadEmail]).toLowerCase()) referredCc = d.referred_email.trim().toLowerCase();
    }

    // Placeholder guard (Alex 2026-11-27): a draft with "[link]" / "{{first_name}}" is never a plain
    // reply (so never auto-sent): it becomes "Need your input" with the question to fill it.
    const unfilled = d.action === 'skip' ? [] : findPlaceholders(d.draft);
    if (unfilled.length) {
      d.action = 'ask_alex';
      d.question_for_alex = d.question_for_alex || `What should replace ${unfilled.slice(0, 3).join(', ')} in Echo's draft?`;
      d.reason = `The draft has a placeholder (${unfilled[0]}): replace it before sending. ${d.reason}`;
    }

    // Echo's reply rules, checked in code (Josh 2026-12-01: a draft with a booking link instead of two times): two
    // specific times when the client's calendar gave two, no booking link unless this client's settings allow one and
    // it is the last resort (draftRules.ts). One more Claude call with the problems; what is still wrong waits for a person.
    let ruleProblems: string[] = [];
    if (!ctx.dryRun && d.action !== 'skip' && d.draft.trim()) {
      const rules = { intent: d.intent, times: offer.times, link: booking.link, prospect: val(f[EF.latestReply]) };
      ruleProblems = draftProblems({ ...rules, draft: d.draft });
      if (ruleProblems.length) {
        const fixed: Draft = await ctx.paid({
          callKey: `${redo ? `redo:${r.id}:${replyAt}:${val(f[RA.updatedAt])}${askTag(ask)}` : `draft:${r.id}:${replyAt}`}:rules`, provider: 'anthropic', units: 1,
          run: () => claude!.structured(DraftSchema, [shared, SEAN_BRIEF, block], varying, `${user}\n${rulesFixInstruction(d.draft, ruleProblems, rules)}`),
          dryRunResult: () => ({ ...d }),
        });
        const again = fixed.action === d.action && fixed.draft.trim() && !findPlaceholders(fixed.draft).length ? draftProblems({ ...rules, draft: fixed.draft }) : null;
        if (again && again.length < ruleProblems.length) { d.draft = fixed.draft; d.confidence = Math.min(d.confidence, fixed.confidence); ruleProblems = again; }
      }
      if (ruleProblems.length) d.reason = `Check before sending: ${ruleProblems.join('; ')}. ${d.reason}`;
    }

    // The prospect picked one specific time: check it and the client's calendar live (Alex 2026-11-27).
    let plan: Plan = { kind: 'none' };
    if (!ctx.dryRun && d.action === 'reply' && (d.time_choice === 'accepts_offered' || d.time_choice === 'proposes_time')) {
      // chosen_time is in the prospect's zone (2026-11-30): converted to the instant there; the office hours stay the client's.
      const pick = pickSlot({ choice: d.time_choice, chosenLocal: d.chosen_time, tz: showTz, offered: earlier, prospectText: val(f[EF.latestReply]), office: { ...settings.office, tz: settings.office.tz || tz } });
      plan = await planBooking(cfg, wsRec, pick, tz);
      // The confirmation the prospect reads is in their zone; the card label stays the client's.
      if ((plan.kind === 'book' || plan.kind === 'manual') && showTz !== tz) plan = { ...plan, long: fmtBooked(plan.start, showTz) };
    }

    // A redo that Echo now thinks needs no reply leaves the old draft as it was (a person decides).
    if (redo && d.action === 'skip') {
      if (ctx.dryRun) { if (ask) await redoDone(ctx.db, redo, 'Not rewritten: dry run (Echo drafting is not switched live), Echo is not switched live', { ask, jobId }); else await trackTask(ctx.db, { agent: 'Echo', key: redoKey(redo), title: redoTitle(val(f[EF.leadName]) || val(f[EF.leadEmail]), val(f[EF.company])), status: 'open', note: 'Dry run (Echo drafting is not switched live): nothing redrafted' }); }
      else await redoDone(ctx.db, redo, `Not redone: Echo now thinks no reply is needed (${d.reason.slice(0, 160)}); the old draft is unchanged`, { ask, jobId });
      counts.skip++;
      return;
    }

    await ctx.step(`${redo ? 'redo-write' : 'write'}:${r.id}:${replyAt}`, async () => {
      const replyId = Number(val(f[EF.replyId]));
      const typeOff = d.action !== 'skip' && !typeAllowed(settings, d.intent);
      if (typeOff) d.reason = `${d.intent} replies are switched off for this client (Inbox Manager → Reply types). ${d.reason}`;
      const action = typeOff ? 'skip' : d.action === 'reply' && !(replyId > 0) ? 'ask_alex' : d.action;
      const question = action === 'ask_alex' ? (d.question_for_alex || (replyId > 0 ? d.reason : 'No EmailBison reply ID on this thread: send it by hand in EmailBison.')) : '';
      let decisionId = '';
      // Booking: open and bookable → the short confirmation (sent only after the booking); no booking
      // possible → "I'll send the invite over" for a person; taken / unclear → Claude's draft with 2 new times.
      const name = val(f[EF.leadName]);
      const fallbackDraft = d.draft.trim() || fallbackText(name, offer.times, booking.link);
      const live = action === 'reply' ? plan : { kind: 'none' as const };
      const draftText = live.kind === 'book' ? confirmationText(name, live.long, live.provider) : live.kind === 'manual' ? manualText(name, live.long) : live.kind === 'retime' ? fallbackDraft : d.draft;
      // A rewrite that changed nothing (2026-12-01, "offer two times" came back word for word the same): not "Rewritten".
      if (redo && ask && !ctx.dryRun && action !== 'skip' && sameDraft(draftText, val(f[RA.draft]))) {
        await redoDone(ctx.db, redo, `Echo couldn't make that change: ${UNCHANGED_NOTE}`, { ask, jobId });
        counts.skip++;
        return { decisionId: '' };
      }
      if (live.kind === 'retime') d.reason = `They picked ${live.label || 'a time'}, but ${live.why}: offering two other times. ${d.reason}`;
      if (live.kind === 'manual') d.reason = `They picked ${live.label}; Echo can't book it (${live.why}): a person sends the invite. ${d.reason}`;
      if (live.kind === 'book') d.reason = `They picked ${live.label}; it is open on the client's calendar (checked live). Approve = book it, then send the confirmation. ${d.reason}`;
      const bookingPolicy: BookingPolicy | null = live.kind === 'book' ? {
        status: 'pending', key: bookingKey(r.id, replyAt, live.start), wsRec, start: live.start, tz: live.tz, label: live.label, long: live.long,
        provider: live.provider, offered: live.offered, fallbackDraft,
      } : null;
      // The client's own send mode (Default Mode / OOO Mode / routing / confidence / max automatic).
      const autoBefore = (() => { try { return Number(JSON.parse(val(f[RA.policy]) || '{}').autoSent ?? 0) || 0; } catch { return 0; } })();
      const auto = redo ? { auto: false, why: 'a redo always waits for a person' } : live.kind === 'manual' ? { auto: false, why: 'a person has to send the calendar invite' }
        : ruleProblems.length && live.kind !== 'book' ? { auto: false, why: `the draft breaks a reply rule (${ruleProblems[0]})` } : autoSendDecision(settings, { ...d, action, draft: draftText }, autoBefore, cfg.seanAutoSendOn);
      if (live.kind === 'manual' && live.reconnect && !ctx.dryRun) await askReconnect(ctx.db, client.name, wsRec, live.why);
      const offersTimes = live.kind !== 'book' && live.kind !== 'manual';
      if (!ctx.dryRun) {
        const eventId = wsRec && replyId > 0 ? `bison:${wsRec}:${replyId}` : '';
        // The reply's own row: what the Reply Queue page shows and approves.
        await at.update(EMAILS, r.id, {
          [RA.state]: action === 'skip' ? 'Skipped' : 'Needs Approval',
          [RA.intent]: d.intent, [RA.draft]: action === 'skip' ? '' : draftText, [RA.humanAction]: auto.auto ? 'Approve Draft' : 'None',
          [RA.seanReason]: d.reason, [RA.seanInput]: question, [RA.updatedAt]: new Date().toISOString(),
          ...(wsRec ? { [RA.wsRecord]: wsRec } : {}),
          ...(eventId ? { [RA.eventId]: eventId, [RA.lastInboundEventId]: eventId } : {}),
          [RA.policy]: JSON.stringify({ agent: 'sean', action, reason: d.reason, they_said: d.they_said, question_for_alex: question, latestReplyAt: replyAt, confidence: d.confidence, ...(/^\d{4}-\d{2}-\d{2}$/.test(d.follow_up_on) ? { followUpOn: d.follow_up_on } : {}), autoSent: autoBefore + (auto.auto ? 1 : 0), ...(auto.auto ? { auto: true, autoWhy: auto.why } : { reviewWhy: auto.why }), calendarEvidence: { times: offersTimes ? offer.times : [], slots: offersTimes ? offer.slots : [], link: booking.link }, ...(referredCc && action !== 'skip' ? { extraCc: [referredCc], referred: referredCc } : {}), ...(bookingPolicy ? { booking: bookingPolicy } : {}), ...(live.kind === 'manual' ? { inviteByHand: { start: live.start, label: live.label, why: live.why } } : {}) }),
        });
        // Draft history (HQ thread page): every version Echo wrote, and whether it was set to send by itself.
        if (!redo && action !== 'skip') await recordDraftEvent(ctx.db, { rec: r.id, kind: 'echo_draft', by: 'Echo', text: draftText, auto: auto.auto, jobId });
        if (auto.auto) {
          // Sent by the engine sender inside the client's office hours; no approval card.
          if (offersTimes && offer.slots.length) await rememberOffered(ctx.db, wsRec, offer.slots, r.id);
          await logActivity(cfg, { event: `${bookingPolicy ? `Auto-booking queued (${bookingPolicy.label})` : 'Auto-reply queued'}: ${val(f[EF.leadName]) || 'prospect'} (${client.name})`, type: 'Approved', agent: 'Echo', details: `Client setting: ${auto.why}. ${d.reason}`, jobId: ctx.job.id });
        } else if (action !== 'skip') {
          if (offersTimes && offer.slots.length) await rememberOffered(ctx.db, wsRec, offer.slots, r.id);
          const who = `${val(f[EF.leadName]) || 'prospect'}${val(f[EF.company]) ? ` at ${val(f[EF.company])}` : ''}`;
          const card = {
            // One card does both, in order: book, then send (Alex 2026-11-27).
            [DF.title]: bookingPolicy ? `Book ${bookingPolicy.label} + send confirmation: ${who}` : live.kind === 'manual' && action === 'reply' ? `Reply to ${who} + send the invite by hand (${live.label})`
              : action === 'reply' ? `Reply to ${who}` : `Need your input: reply to ${who}`,
            [DF.agent]: 'Echo', [DF.status]: 'New', [DF.client]: client.name, [DF.emailsRecord]: r.id,
            [DF.issue]: d.they_said,
            [DF.checked]: action === 'ask_alex' ? `${question} (answer it in HQ: edit the draft, then Send edited)`
              : bookingPolicy ? `${d.reason} If the time is gone when you approve, nothing is booked or sent and a draft with two other times comes back.`
                : live.kind === 'manual' ? `${d.reason} After approving, send the calendar invite for ${live.long} yourself.` : d.reason,
            [DF.fix]: draftText,
            [DF.details]: `Thread: https://send.dulcy.io/inbox?reply_uuid=${val(f[EF.replyUuid])}\nCampaign: ${val(f[EF.campaign])}\n\nLatest message:\n${val(f[EF.latestReply]).slice(0, 2500)}`,
            [DF.action]: action === 'reply' ? 'Approve Reply' : 'None',
          };
          // A redo updates the thread's pending card (one card per thread); otherwise a new card.
          const pending = redo ? await pendingDecisionFor(at, r.id) : '';
          if (pending) { await at.update(DECISIONS, pending, card); decisionId = pending; } else decisionId = await at.create(DECISIONS, card);
        }
        // Same-day call request (Alex 2026-12-01): the client is told now (portal notification + their Slack channel).
        if (!redo && wantsSameDay(d.same_day_call, val(f[EF.latestReply])) && sameDayToClient(settings.sameDay)) {
          const told = await alertClient(cfg, at, wsRec, { prospect: val(f[EF.leadName]), company: val(f[EF.company]), email: val(f[EF.leadEmail]), phone: val(f[EF.phone]), latest: val(f[EF.latestReply]) });
          await logActivity(cfg, { event: `Same-day call request sent to ${client.name}: ${val(f[EF.leadName]) || 'prospect'}`, type: 'Info', agent: 'Echo', details: `Portal: ${told.portal ? 'yes' : 'no'} · Slack: ${told.slack ? 'yes' : 'no'}${told.why ? ` (${told.why})` : ''}`, jobId: ctx.job.id });
        }
        // "Ready to sign / start / send the contract" (Alex 2026-11-29): Alex gets a phone call (hq/urgentCalls.ts; only his number,
        // quiet hours, 3 an hour). Conservative: Echo's flag, buying words in the prospect's own message, no stop / "not yet".
        const ready = !redo && readyToSign({ ...d, action }, val(f[EF.latestReply]));
        if (ready) {
          const name = val(f[EF.leadName]), co = val(f[EF.company]);
          const who = name && co ? `${name} at ${co}` : name || co || 'A prospect';
          await queueUrgent(ctx.db, cfg, {
            type: 'ready_to_sign', agent: 'Cole', // Echo spots it; Cole (sales and closing) calls (Alex 2026-12-11)
            key: `ready:${r.id}:${replyAt}`, ref: r.id, link: `thread/${r.id}`,
            what: `${who}, from the ${client.name} campaign, says they're ready to sign and want to get started`,
            need: action === 'reply' ? 'My reply is waiting for your approval, and they need the contract and onboarding next' : 'They need the contract and onboarding next; I need your input on the reply',
          });
        }
        // A reply that needs Alex (Echo's question for him, or "ready to sign") → told in HQ chat with the draft and the
        // card (Alex 2026-11-30: "they said this, I drafted a reply for you"). Dulcy's own prospects: Cole. Nothing is sent.
        // Off by default (Alex 2026-11-30): email replies stay in Decisions; other agents' chat messages are unchanged.
        if (ctx.cfg.replyChatMessages && !redo && !auto.auto && (action === 'ask_alex' || ready)) {
          const name = val(f[EF.leadName]), co = val(f[EF.company]);
          const { tellAlexAboutReply } = await import('./echoTellsAlex.js');
          await tellAlexAboutReply(ctx.db, {
            emailsRec: r.id, replyAt, who: name && co ? `${name} at ${co}` : name || co || val(f[EF.leadEmail]) || 'A prospect', client: client.name, campaign: val(f[EF.campaign]),
            latest: val(f[EF.latestReply]), theySaid: d.they_said, action: action === 'ask_alex' ? 'ask_alex' : 'reply', question, draft: draftText, ready, decisionId, wsRec,
          });
        }
      }
      await ctx.db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason, decision_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email_record, reply_at) DO UPDATE SET action = EXCLUDED.action, reason = EXCLUDED.reason, decision_id = EXCLUDED.decision_id WHERE sean_drafts.action = 'dry_run'`,
        [r.id, logKey, ctx.dryRun ? 'dry_run' : action, d.reason.slice(0, 500), decisionId || null]);
      if (redo) {
        if (ctx.dryRun) { if (ask) await redoDone(ctx.db, redo, 'Not rewritten: dry run (Echo drafting is not switched live), Echo is not switched live', { ask, jobId }); else await trackTask(ctx.db, { agent: 'Echo', key: redoKey(redo), title: redoTitle(val(f[EF.leadName]) || val(f[EF.leadEmail]), val(f[EF.company])), status: 'open', note: 'Dry run (Echo drafting is not switched live): nothing redrafted' }); }
        else await redoDone(ctx.db, redo, ask ? (action === 'skip' ? 'Not rewritten: this reply type is switched off for the client' : 'Rewritten. Waiting for approval.') : offersTimes && offer.times.length >= 2 ? `Redrafted with two times: ${offer.times.slice(0, 2).join(' or ')}. Waiting for approval.` : `Redrafted, but ${client.name}'s calendar gave no two open times: check the new draft. Waiting for approval.`, { ask, jobId, done: action !== 'skip', text: draftText });
      }
      counts[action as 'reply' | 'skip' | 'ask_alex']++;
      if (auto.auto) counts.auto++;
      return { decisionId };
    });
  };
  const failures: { rec: string; replyAt: string; reason: string; problem: boolean; transient: boolean; who: string }[] = [];
  let worked = 0;
  for (const r of todo) {
    if (redo) { await draftOne(r); continue; }
    const replyAt = val(r.fields[EF.latestReplyAt]);
    try {
      await draftOne(r);
      worked++;
      await clearFailure(ctx.db, r.id, replyAt);
    } catch (e) {
      failures.push({ rec: r.id, replyAt, reason: reasonOf(e), problem: e instanceof ReplyProblem, transient: !(e instanceof ReplyProblem) && isTransient(e),
        who: `${val(r.fields[EF.leadName]) || 'a prospect'}${val(r.fields[EF.company]) ? ` at ${val(r.fields[EF.company])}` : ''}` });
    }
  }
  // An outage is not the replies' fault: a rate limit / connection error, or every reply failing the same unknown way.
  const unknown = failures.filter((x) => !x.problem);
  const outage = unknown.some((x) => x.transient) || (!worked && unknown.length >= 2 && new Set(unknown.map((x) => x.reason)).size === 1);
  const counted = outage ? failures.filter((x) => x.problem) : failures;
  for (const x of counted) {
    const t = await recordFailure(ctx.db, { rec: x.rec, replyAt: x.replyAt, reason: x.reason, jobId });
    if (t.gaveUp) counts.gaveUp++; else counts.failed++;
  }
  // Told once: the Activity Log and Riley (riley.collect -> System Issues) see every reply Echo gave up on.
  const told = await takeUnreported(ctx.db);
  if (told.length) {
    const by = new Map(failures.map((x) => [`${x.rec}|${x.replyAt}`, x.who]));
    await logActivity(cfg, {
      event: `Echo couldn't draft ${told.length} repl${told.length === 1 ? 'y' : 'ies'} after ${ECHO_MAX_TRIES} tries: a person answers ${told.length === 1 ? 'it' : 'them'}`,
      type: 'Step failed', agent: 'Echo', jobId: ctx.job.id,
      details: told.map((x) => `${by.get(`${x.rec}|${x.replyAt}`) ?? 'A reply'} (thread ${x.rec}, reply ${x.replyAt}): ${x.reason}`).join('\n').slice(0, 5000),
    });
    if (cfg.rileyOn) { const { trigger } = await import('../instant/trigger.js'); await trigger(ctx.db, cfg, { kind: 'riley.collect', recordId: 'riley-collect', reason: `Echo gave up on ${told.length} repl${told.length === 1 ? 'y' : 'ies'} (sean.draft ${ctx.job.id})` }).catch(() => undefined); }
  }
  if (outage && unknown.length) throw new RetryableError(`Echo could not draft ${unknown.length} of ${todo.length} replies (${unknown[0].reason}); not counted against them, the next run tries again`);
  return {
    message: `${recs.length} waiting replies; ${todo.length} new: ${counts.reply} drafted (Reply Queue + Slack ✅)${counts.auto ? ` of which ${counts.auto} auto-send (client settings)` : ''}, ${counts.ask_alex} need your input, ${counts.skip} no reply needed${counts.clientOff ? `, ${counts.clientOff} left to the client (Inbox Manager settings)` : ''}${counts.typeOff ? `, ${counts.typeOff} not-interested / delegated not answered for that client (setting off)` : ''}${counts.scheduled ? `, ${counts.scheduled} out of office / check back later: no reply, one follow-up scheduled` : ''}${counts.noClientFile ? `, ${counts.noClientFile} skipped (no client file for the workspace)` : ''}${counts.failed ? `, ${counts.failed} could not be drafted (tried again next run)` : ''}${counts.gaveUp ? `, ${counts.gaveUp} given up after ${ECHO_MAX_TRIES} tries (Inbox + Riley)` : ''}${already}${ctx.dryRun ? ' (dry run: Claude not called, nothing written)' : ''}`,
    waiting: recs.length, ...counts, existing, gaveUpTotal: gaveUpCount + counts.gaveUp, dryRun: ctx.dryRun,
  };
};
