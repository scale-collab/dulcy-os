// Where a campaign plan's lead list comes from (Alex, 2026-12-11). DiscoLike's company search stays the default and
// runs exactly as before. 'past_replies' = leads already in the client's EmailBison workspace(s) (the Airtable Emails
// table, synced from EmailBison), e.g. "past interested leads, all stages, quiet 45+ days, workspaces 65+66".
// Later sources (a Google Sheet, a CSV) plug in the same way: one small adapter per source that returns rows, then the
// same exclusions, the same contact store and sheet tabs, and the same Verify and Finalize, QA, copy and cards.
// A plan that asked for another source never falls back to DiscoLike: a failed or empty import stops the plan.
// Pure (no I/O): the stage that reads and writes is stages/importSource.ts.
import { isPersonalEmail } from '../verify/rules.js';
import type { Contact, ContactFit } from './contacts.js';
import type { Company, FitResult } from './fit.js';

export type ListSource = 'discolike' | 'past_replies';
export interface SourceOpts {
  /** EmailBison workspace ids to read (empty = the plan's own workspace). */
  workspaces?: number[];
  /** Lead Status values to keep ([] = any reply, except the always-excluded ones). */
  statuses?: string[];
  /** Leave out leads whose latest reply is newer than this many days. */
  quiet_days?: number;
  /** Keep free-mail addresses (gmail.com …); off unless the brief says so. */
  include_free?: boolean;
}
export const LIST_SOURCE_LABEL: Record<ListSource, string> = { discolike: 'DiscoLike company search', past_replies: 'Past replies in EmailBison' };
/** Interested-type replies (the Lead Status options on the Emails table). */
export const INTERESTED_STATUSES = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
/** Quiet days when the brief names none: nobody who replied in the last 30 days is written to again. */
export const DEFAULT_QUIET_DAYS = 30;

const PAST = [
  /\b(?:past|previous|prev\.?|old|earlier|former)\s+(?:interested|positive|warm|repl(?:y|ies|ied)|repliers|responders|leads)\b/i,
  /\breviv(?:e|al|ing)\b/i,
  /\b(?:replied|responded)\s+(?:before|earlier|in the past|previously)\b/i,
  /\bpast[\s-]+repl(?:y|ies)\b/i,
  /\balready\s+in\s+(?:email\s*bison|bison)\b/i,
  /\bquiet\s+(?:for\s+)?\d+\s*\+?\s*days?\b/i,
  /\b\d+\s*\+?\s*days?\s+quiet\b/i,
];
/**
 * The list source a brief asks for (Alex's brief and his Request-changes notes). DiscoLike unless the words clearly ask
 * for leads already in EmailBison. Pure.
 */
export function listSourceFrom(text: string | null | undefined): { list_source: ListSource; source_opts: SourceOpts | null } {
  const t = String(text ?? '');
  if (!PAST.some((re) => re.test(t))) return { list_source: 'discolike', source_opts: null };
  // Every workspace the brief names, not just the first ("Workspace 66 … workspaces 65 + 66" = 65 and 66).
  const wsNums = [...t.matchAll(/\b(?:workspaces?|ws)\s*#?\s*(\d+(?:\s*(?:\+|,|&|\band\b|\/)\s*#?\s*\d+)*)/gi)].flatMap((m) => m[1].match(/\d+/g) ?? []);
  const workspaces = [...new Set(wsNums.map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
  const q = /\bquiet\s+(?:for\s+)?(\d+)\s*\+?\s*days?\b/i.exec(t) ?? /\b(\d+)\s*\+?\s*days?\s+(?:quiet|of silence|without a reply|since (?:the|their) last reply)\b/i.exec(t)
    ?? /\b(?:replied|responded|reply|replies)\s+(?:with)?in\s+the\s+(?:last|past)\s+(\d+)\s*days?\b/i.exec(t)
    ?? /\b(\d+)\s*\+\s*days?\s+ago\b/i.exec(t);
  const quiet_days = q ? Math.max(0, Math.min(3650, Number(q[1]))) : DEFAULT_QUIET_DAYS;
  const all = /\b(?:all|any|every(?:one)?)\s+(?:who\s+)?(?:repl(?:y|ies|ied)|responders|responses)\b/i.test(t) && !/\binterested\b/i.test(t);
  const statuses = all ? [] : INTERESTED_STATUSES;
  const include_free = /\b(?:include|keep|with)\s+(?:the\s+)?(?:free|personal|gmail)[\s-]*(?:mail|emails?|addresses)?\b/i.test(t);
  return { list_source: 'past_replies', source_opts: { workspaces, statuses, quiet_days, ...(include_free ? { include_free } : {}) } };
}

/** One past reply thread as the source reads it (one Emails row). */
export interface PastReplyRow {
  email: string; name: string; company: string; status: string; stage: string; latestReplyAt: string; latestReply?: string;
  workspace: string; dnc: boolean; clientHandling: boolean; opportunity?: string; intent?: string;
}
/** Why a row was left out, in the order they are checked (each row is counted once, at its first reason). */
export const EXCLUDE_REASONS = {
  no_email: 'no valid email',
  do_not_contact: 'do not contact / unsubscribed',
  bounced: 'bounced or spam',
  client_dnc_domain: "on the client's Do Not Contact domains",
  booked_or_closed: 'meeting booked or deal closed',
  client_handling: 'the client is handling it',
  status: 'reply type not asked for',
  replied_recently: 'replied within the quiet days',
  free_mail: 'free-mail address (gmail, yahoo …)',
  no_name: 'no first name',
  in_other_plan: "already in another of this client's lists in progress",
  duplicate: 'same email twice (newest kept)',
} as const;
export type ExcludeReason = keyof typeof EXCLUDE_REASONS;
const EMAIL = /^[^\s@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const DNC_STATUS = /do not contact|unsubscrib/i;
const DNC_WORDS = /\bunsubscribe\b|\bremove me\b|\btake me off\b|\bstop (?:emailing|contacting|sending)\b|\bdo not (?:email|contact)\b/i;
const BOOKED = new Set(['booked meeting', 'completed meeting', 'closed deal']);
const domainOf = (email: string) => email.split('@').pop()!.toLowerCase().replace(/^www\./, '');

/**
 * Past reply rows → the leads to import, with a count per exclusion reason. `now` = today (quiet days); `otherPlans` =
 * emails already in another in-progress list of this client; `dncDomains` = the client's Do Not Contact domains. Pure.
 */
export function pickPastReplies(rows: PastReplyRow[], o: SourceOpts & { now: Date; dncDomains?: string[]; otherPlans?: Set<string> }) {
  const excluded = Object.fromEntries(Object.keys(EXCLUDE_REASONS).map((k) => [k, 0])) as Record<ExcludeReason, number>;
  const statuses = (o.statuses ?? INTERESTED_STATUSES).map((s) => s.toLowerCase());
  const dnc = new Set((o.dncDomains ?? []).map((d) => d.toLowerCase()));
  const quietMs = Math.max(0, Number(o.quiet_days ?? DEFAULT_QUIET_DAYS)) * 86_400_000;
  // Newest reply first, so the duplicate kept is the latest thread.
  const sorted = [...rows].sort((a, b) => (Date.parse(b.latestReplyAt) || 0) - (Date.parse(a.latestReplyAt) || 0));
  const seen = new Set<string>();
  const kept: PastReplyRow[] = [];
  const out = (r: ExcludeReason) => { excluded[r]++; };
  for (const r of sorted) {
    const email = r.email.trim().toLowerCase();
    if (!EMAIL.test(email)) { out('no_email'); continue; }
    if (r.dnc || DNC_STATUS.test(r.status) || DNC_STATUS.test(r.intent ?? '') || DNC_WORDS.test(r.latestReply ?? '')) { out('do_not_contact'); continue; }
    if (/bounce|spam/i.test(r.status)) { out('bounced'); continue; }
    const d = domainOf(email);
    if ([...dnc].some((x) => d === x || d.endsWith(`.${x}`))) { out('client_dnc_domain'); continue; }
    if (BOOKED.has(r.stage.trim().toLowerCase()) || /^won$/i.test(String(r.opportunity ?? '').trim())) { out('booked_or_closed'); continue; }
    if (r.clientHandling) { out('client_handling'); continue; }
    if (statuses.length && !statuses.includes(r.status.trim().toLowerCase())) { out('status'); continue; }
    const at = Date.parse(r.latestReplyAt);
    if (quietMs && Number.isFinite(at) && o.now.getTime() - at < quietMs) { out('replied_recently'); continue; }
    if (!o.include_free && isPersonalEmail(email)) { out('free_mail'); continue; }
    if (!splitName(r.name).first) { out('no_name'); continue; }
    if (o.otherPlans?.has(email)) { out('in_other_plan'); continue; }
    if (seen.has(email)) { out('duplicate'); continue; }
    seen.add(email);
    kept.push({ ...r, email });
  }
  return { kept, excluded, found: rows.length };
}

/** "Jane van Doe" → first "Jane", last "van Doe"; an email-looking name is no name. Pure. */
export function splitName(name: string): { first: string; last: string } {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!n || n.includes('@')) return { first: '', last: '' };
  const [first, ...rest] = n.split(' ');
  return { first, last: rest.join(' ') };
}

/** One kept past reply → the engine's Contact (Tier 1, source past_replies) and its company row. Pure. */
export function toImported(r: PastReplyRow): { contact: Contact; fit: ContactFit; company: Company; companyFit: FitResult } {
  const { first, last } = splitName(r.name);
  const domain = domainOf(r.email);
  const company = r.company.trim();
  const when = r.latestReplyAt ? r.latestReplyAt.slice(0, 10) : 'date UNKNOWN';
  return {
    contact: { domain, name: [first, last].filter(Boolean).join(' '), first_name: first, last_name: last, title: '', seniority: '', department: '', email: r.email, linkedin_url: '', person_country: '', person_state: '', company_name: company, source: 'past_replies' },
    fit: { tier: 'Tier 1', reasons: [], signals: [`Past reply: ${r.status || 'no status'}${r.stage ? ` · ${r.stage}` : ''}, last reply ${when}`] },
    company: { domain, name: company || undefined },
    companyFit: { domain, decision: 'fit', reasons: [], signals: ['Imported from past replies'] },
  };
}

/** "40 replied within the quiet days · 12 do not contact / unsubscribed" (only reasons with a count). Pure. */
export function excludedText(x: Record<string, number>): string {
  return (Object.keys(EXCLUDE_REASONS) as ExcludeReason[]).filter((k) => (x[k] ?? 0) > 0).map((k) => `${x[k].toLocaleString('en-US')} ${EXCLUDE_REASONS[k]}`).join(' · ');
}

/** The base of a workspace / client name, to check a named workspace belongs to the plan's client. Pure. */
export function clientBase(name: string): string {
  return String(name ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, '').replace(/\d+$/, '');
}
/** Does a workspace name belong to the client (same base name, one starting with the other)? Pure. */
export function sameClient(workspaceName: string, clientName: string): boolean {
  const a = clientBase(workspaceName); const b = clientBase(clientName);
  if (a.length < 4 || b.length < 4) return a === b && a.length > 0;
  return a.startsWith(b) || b.startsWith(a);
}
