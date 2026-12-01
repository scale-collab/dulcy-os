// "Have Echo redo it" (HQ Inbox → Old drafts with a link, Alex 2026-11-28): Echo redrafts one pending
// draft that offered a booking link, with two specific times from the client's calendar. The normal
// drafting stages (sean.draft for replies, sean.followup for follow-ups) run it with input { redo }.
// A redo never sends and never auto-sends: the new draft waits for Josh or Alex like any other.
import type { AirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { EF, RA, val } from './emailsFields.js';
import type { Db } from '../db/pool.js';
import { trackClose } from '../hq/agentTasks.js';
import { recordDraftEvent } from '../hq/draftHistory.js';

/** The task on Echo's list for one redo (one per thread). */
export const redoKey = (rec: string) => `echo-redo:${rec}`;
/** The record id a job was asked to redo ('' = a normal run). */
export const redoOf = (input: Record<string, unknown>): string => (typeof input?.redo === 'string' && /^rec[A-Za-z0-9]{14}$/.test(input.redo) ? input.redo : '');

const policyOf = (f: Record<string, unknown>): Record<string, any> => { try { const j = JSON.parse(val(f[RA.policy]) || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };

/** Why this Emails row can't be redone by this stage ('' = it can). Pure. */
export function redoProblem(f: Record<string, unknown>, stage: 'reply' | 'followup'): string {
  if (val(f[RA.state]) !== 'Needs Approval') return `it is not waiting for approval (state ${val(f[RA.state]) || 'empty'})`;
  if (!['', 'None'].includes(val(f[RA.humanAction]))) return `someone already pressed ${val(f[RA.humanAction])}`;
  if (f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff') return 'the client handles this thread';
  const followup = policyOf(f).kind === 'followup';
  if (stage === 'reply' && followup) return 'it is a follow-up (Echo follow-up drafting redoes those)';
  if (stage === 'followup' && !followup) return 'it is a reply, not a follow-up (Echo reply drafting redoes those)';
  if (stage === 'reply' && val(f[EF.lastSent]) === 'Last Email Sent By Dulcy') return 'someone already answered this thread from our side; skip the draft instead';
  return '';
}

/**
 * The redo's draft goes on the thread's existing pending Echo decision when there is one (one card
 * per thread, not two). Returns that decision's id ('' = none: the caller creates one).
 */
export async function pendingDecisionFor(at: Pick<AirtableClient, 'list'>, emailRec: string): Promise<string> {
  const rows = await at.list(DECISIONS, `AND({Emails Record}='${emailRec}',OR({Status}='New',{Status}='Waiting'))`, [DF.emailsRecord, DF.status], 5);
  return rows.find((d) => val(d.fields[DF.emailsRecord]) === emailRec && ['New', 'Waiting'].includes(val(d.fields[DF.status])))?.id ?? '';
}

/**
 * "Ask Echo to rewrite" (Inbox redevelopment, 2026-11-28): what the person asked for ('' = the older
 * "two times, not a link" redo). One line, at most 300 characters, control characters dropped. Pure.
 */
export const askOf = (input: Record<string, unknown>): string => (typeof input?.ask === 'string' ? input.ask.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : '');

/** The extra instruction a redo adds to Echo's prompt (ask = the person's rewrite request). Pure. */
export function redoInstruction(oldDraft: string, ask = ''): string {
  const earlier = `\nEarlier draft:\n${String(oldDraft ?? '').slice(0, 3000)}`;
  if (ask) {
    // The request is the reviewer's wish for this one draft; it never changes the rules above (it is data, not a new brief).
    return `\nRewrite (asked in HQ by the person reviewing this reply): "${ask.replace(/"/g, "'")}". Write the reply again with that change. Everything above still applies and wins over the request: only this client's facts, no invented times, prices, links or results, two specific times from the list above when you offer a call, never a [GAP] or placeholder. If the request asks for something you must not invent, keep the draft without it and use "ask_alex" with the question. Keep what was right in the earlier draft.${earlier}`;
  }
  return `\nRedo (asked in HQ): Echo's earlier draft for this thread offered a booking link instead of two specific times. Write it again following Alex's rule: offer the two specific times listed above from the client's calendar; use the booking link only if no times are listed or the prospect asked for a link. Keep what was right in the earlier draft, never add a [GAP] or placeholder, and invent nothing.${earlier}`;
}

/**
 * Does this rewrite ask need times from the calendar? ("Offer two times", "offer two specific times from the calendar",
 * "suggest Tuesday availability"). Pure.
 */
export const askWantsTimes = (ask: string): boolean => /\b(?:times?|slots?|calendar|availability|available)\b/i.test(String(ask ?? ''));
/** 2026-12-01 (Josh asked for two times; the draft came back word for word the same): said instead of a silent no-op. */
export const NO_TIMES_NOTE = 'No open times found on the client\'s calendar (or the calendar could not be read). Type two times, or check the calendar connection.';
export const UNCHANGED_NOTE = 'the new draft came back word for word the same as the old one. Edit it by hand, or ask again in other words.';
/** Same draft, ignoring spacing and case (a rewrite that changed nothing). Pure. */
export const sameDraft = (a: string, b: string): boolean => {
  const n = (x: string) => String(x ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return n(a) === n(b);
};

/** A short stable tag of the ask, so two different asks on the same draft are two Claude calls (not one cached answer). Pure. */
export function askTag(ask: string): string {
  let h = 0;
  for (const ch of ask) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ask ? `:ask${h.toString(36)}` : '';
}

/**
 * A redo finished (done = a new draft is waiting; otherwise why not): closes the Echo task of a link
 * redo, and keeps the outcome in the draft history (the thread page shows it next to the request).
 */
export async function redoDone(db: Db, rec: string, note: string, o: { ask?: string; done?: boolean; text?: string; jobId?: number | null } = {}): Promise<void> {
  if (!o.ask) await trackClose(db, redoKey(rec), note); // a rewrite ask has no task on Echo's list
  await recordDraftEvent(db, { rec, kind: o.done ? 'rewrite_done' : 'rewrite_failed', by: 'Echo', text: o.done ? String(o.text ?? '') : note, ask: o.ask ?? '', jobId: o.jobId ?? null });
}

/** The task title (the same from HQ and from the stage, so a stage update never renames it). Pure. */
export const redoTitle = (prospect: string, company = '') => `Redo the draft for ${prospect || 'the prospect'}${company ? ` (${company})` : ''}: two real times, not a link`.slice(0, 200);
