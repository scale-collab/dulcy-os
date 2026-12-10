// Account health loop (Alex 2026-11-25, rules/RULES.md "Account health loop").
//  - An email account scoring under 60% on an inbox placement test is RESTED: cold daily limit 0
//    (1 if EmailBison refuses 0) for a week, old limit saved. Automatic; Alex is told in Slack.
//  - The next weekly (Friday) test is the retest. Better → the old limit comes back (automatic).
//    Still bad → the domain's blacklist result is read again, and a replacement (1 .com domain at
//    $9.99 + 2 Google accounts via Cheap Inboxes) goes to the Spam Remediation Queue + a Slack
//    decision. Nothing is bought without Alex's ✅ (then the existing n8n "Approve Domain
//    Replacement" flow prepares the purchase request).
//  - Also used by the bounce agent when one account is the cause of the bounces.
// Replaces the n8n "[Email Accounts] Automated Spam Protocol" (it never processed a test).
import type { Stage } from './index.js';
import type { JobContext } from '../context.js';
import { PermanentError } from '../errors.js';
import { bisonForTeam, type BisonClient } from '../providers/emailbison.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { logActivity } from '../activity.js';
import { alert, alertUrl } from '../log.js';
import { saveReport, slackReports } from '../hq/reports.js';
import { trackClose, trackTask } from '../hq/agentTasks.js';

/** HQ: the per-account key (a replacement waiting for Alex's ✅ keeps one; a plain rest no longer makes one). */
export const restTaskKey = (accountRecordId: string) => `rest:${accountRecordId}`;
/**
 * ONE task for all resting inboxes (Alex 2026-11-30: 165 "Rest <inbox>" tasks on Atlas's list → one task per run,
 * "165 inboxes resting · next test Fri", with the inboxes in its details). Kind "rest" (calendar time).
 */
export const REST_ALL_KEY = 'rest:all';
export interface RestingInbox { email: string; retestDue: string; limit: number | null }
const WEEKDAY = (iso: string) => new Date(iso).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' });
const MD = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', timeZone: 'America/New_York' });
/** The one rest task's title, details and next retest; null = nothing resting. Pure. */
export function restSummary(rows: RestingInbox[], now = new Date()): { title: string; details: string; next: string | null; count: number } | null {
  if (!rows.length) return null;
  const due = rows.map((r) => r.retestDue).filter((d) => Number.isFinite(Date.parse(d))).sort();
  const next = due.find((d) => Date.parse(d) >= now.getTime() - DAY) ?? due[0] ?? null;
  const title = `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'inbox' : 'inboxes'} resting${next ? ` · next test ${WEEKDAY(next)}` : ''}`;
  const lines = [...rows].sort((a, b) => (a.retestDue || '9').localeCompare(b.retestDue || '9') || a.email.localeCompare(b.email))
    .map((r) => `- ${r.email || 'UNKNOWN inbox'} · ${r.limit === null ? 'limit UNKNOWN' : `${r.limit}/day`} · retest ${r.retestDue && Number.isFinite(Date.parse(r.retestDue)) ? `${WEEKDAY(r.retestDue)} ${MD(r.retestDue)}` : 'UNKNOWN'}`);
  const head = `Resting at 0/day until their next weekly placement test (under ${PASS_SCORE}% = rest; better on the retest = the old limit comes back).`;
  const kept: string[] = []; let len = head.length;
  for (const l of lines) { if (len + l.length + 40 > 4000) break; kept.push(l); len += l.length + 1; }
  const more = lines.length - kept.length;
  return { title, count: rows.length, next, details: [head, ...kept, ...(more ? [`…and ${more} more (Deliverability shows them all)`] : [])].join('\n') };
}
/** Refresh the one rest task from Airtable (every account at "Resting 7 Days"); closes it when none rest. Returns the count. */
export async function syncRestSummary(db: JobContext['db'], at: Pick<AirtableClient, 'list'>, now = new Date()): Promise<number> {
  const rows = await at.list(ACCOUNTS, `AND({Spam Protocol Stage}='Resting 7 Days',${NOT_CANCELLED_INBOX})`, [EA.email, EA.retestDue, EA.dailyLimit], 5000);
  const sum = restSummary(rows.map((r) => ({ email: v(r.fields[EA.email]), retestDue: v(r.fields[EA.retestDue]), limit: v(r.fields[EA.dailyLimit]) === '' ? null : n(r.fields[EA.dailyLimit]) })), now);
  if (!sum) { await trackClose(db, REST_ALL_KEY, 'No inbox is resting'); return 0; }
  await trackTask(db, {
    agent: 'Atlas', key: REST_ALL_KEY, title: sum.title, status: 'in_progress', priority: 'normal', details: sum.details,
    note: `${sum.count} at 0/day until their retest${sum.next ? ` (next ${WEEKDAY(sum.next)} ${MD(sum.next)})` : ''}`,
    due: sum.next ? new Date(sum.next) : null, waitingUntil: sum.next ? new Date(sum.next) : null, link: 'deliverability', decision: null,
    job: { kind: 'account.health', recordId: 'account-health', input: {} },
  });
  return sum.count;
}

export const PLACEMENT = 'tblGjv6A5r7md3kxX';
export const PT = {
  email: 'fldBOeDrX0BGFeY6X', emailId: 'fld0Nxt1E3rI6lLFX', workspaceId: 'fldN4eGJiYsVTJwjl', testId: 'fldBis89MNzkqMYt2',
  overall: 'fldYG3TvlGxy61KFT', google: 'fldd7MeNv7pQBlfvn', outlook: 'fldG8jFN4BRJswCXH', testDate: 'fldJRrQ2jtZ8PkiPb', client: 'fldACO8xl50dYOjYt',
  processed: 'fldJD138nxBbamCB0', outcome: 'fld3e9lL2t10b1tYG', error: 'fldGYnsHNtyKLnF5i', processedAt: 'fldr1zN2ToL0wuz9r',
} as const;
export const ACCOUNTS = 'tblMSOBJ0wMgxSg4l';
/**
 * 2026-12-03 (Alex approved Riley's card): inboxes and domains of a cancelled order (Cheap Inboxes "Dulcy CI (8)") are
 * marked Status = Cancelled / Purchase Status = Cancelled in Airtable. They are never capacity, never retested or
 * restored, never a warm-up red flag. Formula parts, by field name.
 */
export const NOT_CANCELLED_INBOX = "{Status}!='Cancelled'";
export const NOT_CANCELLED_DOMAIN = "{Purchase Status}!='Cancelled'";
export const EA = {
  email: 'fldRYSB93NNdBc4Js', emailId: 'fldR19WUqSSBVQcPO', workspaceId: 'fldWB4pvEgQ8aYlT2', client: 'flduDcGap2GSsqUia', dailyLimit: 'fldBP1gljUUM44JMk',
  status: 'fldzPjNciWil86nkI', healthReason: 'fldkU6bwyH0dsCGBE', campaigns: 'fldJJWRwowtWJhIfg', domains: 'fldzuKJl0AnFCtYEB',
  stage: 'fldkK0KB2ttWIqKul', restStarted: 'fldZID9r0H6FhD0Ya', retestDue: 'fldPeFfqi3dxGQYrN', lastScore: 'fldIJE2zZVbkMIYuD', previousLimit: 'fld1jbMReaLxB73yL',
  failedTests: 'flddxhrjtkuW9LDMO', lastAction: 'fldfm2qyk8GoS6aJ8', error: 'fldUz0HiftgoiKp1j', lastTestId: 'fldh26scJnI2X5qEO', queue: 'fldjWXpKngzTrWEQV',
} as const;
export const DOMAINS = 'tblJHdcoT1x3vh3DN';
/**
 * 2026-12-06 (Alex): "make sure Atlas knows what domains we own. If I cancel inboxes and domains and then it fails to
 * test and says replace this, that's money we don't want to spend." Every domain whose Purchase Status is Cancelled
 * (e.g. the 75 Dulcy .info domains Alex let expire). An inbox on one is skipped: no rest, no retest, no replacement.
 */
export async function cancelledDomains(at: { list: (t: string, f: string, fields: string[], max?: number) => Promise<{ fields: Record<string, unknown> }[]> }): Promise<Set<string>> {
  const rows = await at.list(DOMAINS, "{Purchase Status}='Cancelled'", [DM.name, DM.purchaseStatus], 5000);
  const s = new Set<string>();
  for (const r of rows) { const name = v(r.fields[DM.name]).toLowerCase(); if (name && v(r.fields[DM.purchaseStatus]) === 'Cancelled') s.add(name); }
  return s;
}
export const domainOfEmail = (email: string) => (email.split('@')[1] ?? '').trim().toLowerCase();
/**
 * 2026-12-06 (Alex: "Atlas should know what accounts are active/inactive"): an inbox on a domain we cancelled is marked
 * Status = Cancelled in Email Accounts, so capacity, tests and cards only see inboxes we own. Returns how many were
 * marked and the ones still attached to a campaign (Alex decides about removing them from the campaign).
 */
export async function syncCancelledInboxes(at: Pick<AirtableClient, 'list' | 'update'>, opts: { dryRun?: boolean } = {}): Promise<{ marked: string[]; inCampaigns: string[]; workspaces: number[]; queueClosed: string[] }> {
  const cancelled = await cancelledDomains(at);
  if (!cancelled.size) return { marked: [], inCampaigns: [], workspaces: [], queueClosed: [] };
  const rows = await at.list(ACCOUNTS, NOT_CANCELLED_INBOX, [EA.email, EA.status, EA.campaigns, EA.workspaceId], 10000);
  const marked: string[] = [], inCampaigns: string[] = [], workspaces = new Set<number>();
  for (const r of rows) {
    const email = v(r.fields[EA.email]);
    if (v(r.fields[EA.status]) === 'Cancelled' || !cancelled.has(domainOfEmail(email))) continue;
    if (!opts.dryRun) await at.update(ACCOUNTS, r.id, { [EA.status]: 'Cancelled' });
    marked.push(email);
    if (links(r.fields[EA.campaigns]).length) inCampaigns.push(email);
    if (n(r.fields[EA.workspaceId]) > 0) workspaces.add(n(r.fields[EA.workspaceId]));
  }
  // 2026-12-10 (Alex: "we deleted them already, why is that still there"): a Spam Remediation Queue row still
  // Pending Review for a cancelled domain is closed (Rejected). Cancelling a domain used to leave its row open forever.
  const queueClosed: string[] = [];
  const open = await at.list(QUEUE, `{Status}='Pending Review'`, [SQ.name, SQ.status], 2000).catch(() => []);
  for (const q of open) {
    const domain = (v(q.fields[SQ.name]).split('@')[1] ?? '').trim().toLowerCase();
    if (!domain || !cancelled.has(domain) || v(q.fields[SQ.status]) !== 'Pending Review') continue;
    if (!opts.dryRun) await at.update(QUEUE, q.id, { [SQ.status]: 'Rejected' });
    queueClosed.push(v(q.fields[SQ.name]));
  }
  // The EmailBison workspaces of the inboxes just marked: Atlas takes them off those workspaces' campaigns (inbox.off_campaigns).
  return { marked, inCampaigns, workspaces: [...workspaces].sort((a, b) => a - b), queueClosed };
}
export const DM = { name: 'fld1CJjKp6bfC9nD8', purchaseStatus: 'fldjSv1gRrfcAPWwh', blacklistStatus: 'fldpv3pjY2BycGXLm', blacklistCount: 'fldIDXl70fdK1wn9S', blacklistsFound: 'fldw6A1GnyKLq9GI6', lastBlacklistCheck: 'fldw3aT7ozv9pI2oQ' } as const;
export const QUEUE = 'tblaJZ3ru2TOiHOOM';
export const SQ = {
  name: 'fldu2RkpFCGwtdAUD', account: 'fldHln6UwRPQPCR2r', domain: 'fldA0Uas1X8cSJpIW', client: 'fldwr2yLg9xMCrvXH', action: 'fldWAjL5wchMXjLrb', reason: 'fldv5olz4qtXneILN',
  score: 'fldTfb27YyugnfObr', failed: 'fldho7a9IRUbXTVOP', status: 'fldqi6Adyoxi13ptt', approve: 'fldpQKr6EfqIuITBg', key: 'fldQOcWPnvuzSKQaB', createdAt: 'fldyKxTfrhUD1PJfk',
} as const;

/** Alex: under 60% = rest. */
export const PASS_SCORE = 60;
const DAY = 86_400_000;
const v = (x: unknown): string => (Array.isArray(x) ? v(x[0]) : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? (x as any).id ?? '') : String(x)).trim();
const links = (x: unknown): string[] => (Array.isArray(x) ? x.map((y) => (typeof y === 'string' ? y : (y as any)?.id)).filter(Boolean) : []);
const n = (x: unknown, d = 0) => (Number.isFinite(Number(v(x))) && v(x) !== '' ? Number(v(x)) : d);

/**
 * When the retest is due. Bounce rests (and anything not from a weekly test): 6.5 days after the rest.
 * Round 6 fix (2026-11-28): a rest from a placement score is retested by the NEXT Friday run, even
 * when EmailGuard finished the failing score on Saturday: e.g. scored Sat 11/28 20:00 ET, 6.5 days
 * alone = Fri 12/4 08:00 ET, so a 12/4 score that arrived at 07:00 would only "hold" and the inbox
 * would sit at 0/day a second week. Due = the earlier of start + 6.5 days and 00:00 New York on the
 * Friday after the score's run (the Friday on or before its New York day). Pure.
 */
export function retestDueFor(startIso: string, fromPlacement: boolean): string {
  const start = Date.parse(startIso);
  const plain = new Date(start + 6.5 * DAY);
  if (!fromPlacement || !Number.isFinite(start)) return plain.toISOString();
  const nyDay = new Date(start).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const wd = new Date(`${nyDay}T12:00:00Z`).getUTCDay();
  const run = Date.parse(`${nyDay}T12:00:00Z`) - ((wd - 5 + 7) % 7) * DAY;
  const next = new Date(run + 7 * DAY).toISOString().slice(0, 10);
  // 00:00 in New York that day: noon UTC minus New York's offset, minus 12 hours.
  const noon = Date.parse(`${next}T12:00:00Z`);
  const nyNoonHour = Number(new Date(noon).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
  const midnight = noon + (12 - nyNoonHour) * 3_600_000 - 12 * 3_600_000;
  // A mid-week test (the "Run test" button on a Thursday) still rests about a week: never a retest within 4 days.
  if (midnight - start < 4 * DAY) return plain.toISOString();
  return new Date(Math.min(plain.getTime(), midnight)).toISOString();
}

export type HealthAction = 'rest' | 'recover' | 'replace' | 'hold' | 'none';
/** Pure decision: what to do with this account after this test. */
export function decide(a: { stage: string; retestDue: string }, test: { score: number; at: string }): HealthAction {
  const poor = test.score < PASS_SCORE;
  const stage = a.stage || 'Monitoring';
  if (stage.startsWith('Replace')) return 'none'; // waiting for Alex's purchase approval
  if (stage !== 'Resting 7 Days') return poor ? 'rest' : 'none';
  const due = Date.parse(a.retestDue);
  const isRetest = !Number.isFinite(due) || Date.parse(test.at) >= due;
  if (!isRetest) return poor ? 'hold' : 'none';
  return poor ? 'replace' : 'recover';
}

/** The workspace's own key (env, or Airtable on the first call); none = noOwnKeyError. Never switched (2026-12-01). */
function bisonFor(ctx: JobContext, teamId: number) {
  return bisonForTeam(ctx.cfg, ctx.cfg.bounceCheckKey, teamId);
}

/** Set the daily limit to 0 (or 1 when EmailBison will not take 0). Returns the limit that was set. */
async function restLimit(ctx: JobContext, b: BisonClient, senderId: number, key: string): Promise<number> {
  return ctx.paid({
    callKey: `rest:${senderId}:${key}`, provider: 'emailbison', units: 0, scope: 'record',
    run: async () => {
      try { await b.setDailyLimit([senderId], 0); return 0; } catch { await b.setDailyLimit([senderId], 1); return 1; }
    },
    dryRunResult: () => 0,
  });
}

export interface RestInput { accountRecordId: string; senderId: number; teamId: number; email: string; reason: string; score?: number; testId?: string; restAt?: string; clientIds?: string[]; campaignIds?: string[] }

/**
 * Rest one account for a week (shared by the weekly tests and the bounce agent). `summary` = false: the caller
 * refreshes the one "inboxes resting" task itself once at the end of its run (the weekly tests).
 */
export async function restAccount(ctx: JobContext, at: Pick<AirtableClient, 'update' | 'get' | 'create' | 'list'>, i: RestInput, o: { summary?: boolean } = {}): Promise<{ limit: number; previous: number }> {
  const b = bisonFor(ctx, i.teamId);
  const acct = await at.get(ACCOUNTS, i.accountRecordId, Object.values(EA));
  const f = acct?.fields ?? {};
  if (v(f[EA.stage]) === 'Resting 7 Days') return { limit: n(f[EA.dailyLimit]), previous: n(f[EA.previousLimit]) };
  let current = n(f[EA.dailyLimit], -1);
  if (current < 0) current = (await b.senderEmailDetails(i.senderId).catch(() => ({ dailyLimit: 15 }))).dailyLimit;
  const previous = current > 1 ? current : n(f[EA.previousLimit], 15) || 15;
  const limit = await restLimit(ctx, b, i.senderId, i.testId || i.restAt || 'bounce');
  const start = i.restAt ?? new Date().toISOString();
  const due = retestDueFor(start, i.score !== undefined && !!i.testId);
  const reasons = [...new Set([...(Array.isArray(f[EA.healthReason]) ? (f[EA.healthReason] as any[]).map(v) : []), i.reason.startsWith('Bounce') ? 'High Bounce Rate' : 'Poor Inbox Placement'])];
  await at.update(ACCOUNTS, i.accountRecordId, {
    [EA.stage]: 'Resting 7 Days', [EA.status]: 'Resting', [EA.healthReason]: reasons, [EA.dailyLimit]: limit, [EA.previousLimit]: previous,
    // Retest = the next Friday run (6.5 days, or the next Friday's 00:00 New York for a Saturday score).
    [EA.restStarted]: start, [EA.retestDue]: due,
    // Last Spam Protocol Action is a dateTime field: the time only (the what is in the activity log).
    [EA.failedTests]: n(f[EA.failedTests]) + 1, [EA.lastAction]: new Date().toISOString(), [EA.error]: '',
    ...(i.score !== undefined ? { [EA.lastScore]: i.score } : {}), ...(i.testId ? { [EA.lastTestId]: i.testId } : {}),
  });
  await logActivity(ctx.cfg, { event: `Account rested 7 days: ${i.email}`, type: 'Fixed', agent: 'Atlas', details: `${i.reason}\nDaily limit ${previous} → ${limit} until the next weekly placement test.`, emailAccountRecordIds: [i.accountRecordId], clientRecordIds: i.clientIds ?? links(f[EA.client]), campaignRecordIds: i.campaignIds ?? links(f[EA.campaigns]), jobId: ctx.job.id });
  // HQ: ONE task for all resting inboxes (Alex 2026-11-30), not one per inbox; a planned wait until the next retest.
  if (o.summary !== false) await syncRestSummary(ctx.db, at).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'rest task not refreshed', err: String((e as Error).message ?? e).slice(0, 200) })));
  return { limit, previous };
}

/** Why a placement test could not be processed, in plain words, and who fixes it. Pure. */
export function failureReason(msg: string): { key: string; text: string } {
  const m = String(msg ?? '');
  if (/no Email Accounts record/i.test(m)) return { key: 'no-account', text: 'No Email Accounts record for this inbox (the Email Accounts sync has not added it, or the test has no Email ID)' };
  if (/INVALID_VALUE_FOR_COLUMN|INVALID_MULTIPLE_CHOICE|cannot (parse|accept)|422/i.test(m)) return { key: 'airtable-refused', text: 'The database refused the update (a field got the wrong kind of value: a code bug)' };
  if (/EMAILBISON_KEY|BOUNCE_CHECK_KEY|emailbison|sender|daily.?limit|\b40[134]\b|\b429\b|\b5\d\d\b/i.test(m)) return { key: 'emailbison', text: 'EmailBison refused the daily-limit change (key, workspace or rate limit)' };
  return { key: 'other', text: 'Another error' };
}
/** The "could not process" part of the report, grouped by reason, with who fixes it. Pure. */
export function failureLines(failed: string[]): string[] {
  if (!failed.length) return [];
  const groups = new Map<string, { text: string; items: string[]; sample: string }>();
  for (const f of failed) {
    const i = f.indexOf(': ');
    const email = i > 0 ? f.slice(0, i) : f, msg = i > 0 ? f.slice(i + 2) : '';
    const r = failureReason(msg);
    const g = groups.get(r.key) ?? { text: r.text, items: [], sample: msg };
    g.items.push(email); groups.set(r.key, g);
  }
  const out = [`:grey_question: Could not process ${failed.length} test${failed.length === 1 ? '' : 's'}. Riley fixes this; these inboxes were not moved on in the spam protocol.`];
  for (const g of groups.values()) {
    const note = g.text.startsWith('The database refused') ? '. The daily limit may already be 0 in EmailBison for these: Riley checks them' : '';
    out.push(`• ${g.text}: ${g.items.length} (${g.items.slice(0, 5).join(', ')}${g.items.length > 5 ? `, +${g.items.length - 5} more` : ''})${note}${g.sample ? `. Error: ${g.sample.slice(0, 160)}` : ''}`);
  }
  out.push('The tests are marked Failed in Inbox Placement Testing; the next weekly test is read again.');
  return out;
}

export const accountHealthStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const from = String(ctx.job.input.from ?? cfg.accountHealthFrom);
  // LEN(…&'') keeps a real 0% score: Airtable treats 0 as equal to '' (11/28: 30 inboxes at 0% were skipped).
  const tests = await at.list(PLACEMENT, `AND(NOT({Spam Protocol Processed}),IS_AFTER(CREATED_TIME(),'${from}'),LEN({Overall Score}&'')>0)`, Object.values(PT), Number(ctx.job.input.max ?? 300), { sortField: 'Test Date' });
  const backToWork: { accountId: string; email: string; clientIds: string[]; campaignIds: string[] }[] = [];
  const out = { tests: tests.length, rested: [] as string[], recovered: [] as string[], replace: [] as string[], held: 0, ok: 0, failed: [] as string[], cancelledDomain: 0 };
  const cancelled = tests.length ? await cancelledDomains(at) : new Set<string>();
  // Atlas keeps Email Accounts honest first: inboxes on cancelled domains become Status = Cancelled.
  const inactive = ctx.dryRun ? null : await syncCancelledInboxes(at).catch(() => null);
  // …and takes them off every campaign that still has them (Alex 2026-12-06), one job per workspace.
  if (inactive?.workspaces.length) await (await import('./offCampaigns.js')).queueOffCampaigns(ctx.db, cfg, inactive.workspaces).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'off-campaigns not queued', err: String((e as Error).message ?? e).slice(0, 200) })));

  for (const t of tests) {
    const tf = t.fields;
    const email = v(tf[PT.email]), emailId = n(tf[PT.emailId]), ws = n(tf[PT.workspaceId]), score = n(tf[PT.overall], -1);
    const testAt = t.createdTime ?? (v(tf[PT.testDate]) ? `${v(tf[PT.testDate])}T12:00:00.000Z` : new Date().toISOString());
    const mark = (outcome: string, error = '') => ctx.dryRun ? Promise.resolve() : at.update(PLACEMENT, t.id, { [PT.processed]: true, [PT.outcome]: outcome, [PT.error]: error, [PT.processedAt]: new Date().toISOString() });
    try {
      const acct = (await at.list(ACCOUNTS, `{Email ID}=${emailId}`, Object.values(EA), 3)).find((a) => !ws || n(a.fields[EA.workspaceId]) === ws) ?? null;
      if (!acct) { const why = `no Email Accounts record with Email ID ${emailId}`; await mark('Failed', why); out.failed.push(`${email}: ${why}`); continue; }
      const af = acct.fields;
      // Cancelled inbox (its provider order was cancelled, e.g. CI (8), 2026-12-03): never rest, retest or restore it.
      if (v(af[EA.status]) === 'Cancelled') { if (!ctx.dryRun) await mark('No Action', 'inbox cancelled: skipped'); continue; }
      // Domain we no longer own (Purchase Status = Cancelled, Alex 2026-12-06): never rest, retest or replace it.
      if (cancelled.has(domainOfEmail(email || v(af[EA.email])))) { out.cancelledDomain++; if (!ctx.dryRun) await mark('No Action', 'domain cancelled: skipped'); continue; }
      const action = decide({ stage: v(af[EA.stage]), retestDue: v(af[EA.retestDue]) }, { score, at: testAt });
      const clients = links(af[EA.client]), camps = links(af[EA.campaigns]);
      if (ctx.dryRun) { (action === 'rest' ? out.rested : action === 'recover' ? out.recovered : action === 'replace' ? out.replace : []).push(email); continue; }

      if (action === 'rest') {
        await restAccount(ctx, at, { accountRecordId: acct.id, senderId: emailId, teamId: ws, email, reason: `Inbox placement ${score}% (under ${PASS_SCORE}%)`, score, testId: v(tf[PT.testId]) || t.id, restAt: testAt, clientIds: clients, campaignIds: camps }, { summary: false });
        await mark('Rest Started'); out.rested.push(`${email} (${score}%)`);
      } else if (action === 'recover') {
        const back = n(af[EA.previousLimit], 15) || 15;
        await ctx.paid({ callKey: `recover:${emailId}:${t.id}`, provider: 'emailbison', units: 0, scope: 'record', run: async () => { await bisonFor(ctx, ws).setDailyLimit([emailId], back); return back; }, dryRunResult: () => 0 });
        await at.update(ACCOUNTS, acct.id, { [EA.stage]: 'Recovered', [EA.status]: 'Healthy', [EA.dailyLimit]: back, [EA.lastScore]: score, [EA.lastTestId]: v(tf[PT.testId]),
          [EA.healthReason]: (Array.isArray(af[EA.healthReason]) ? (af[EA.healthReason] as any[]).map(v) : []).filter((r) => r !== 'Poor Inbox Placement' && r !== 'High Bounce Rate'), [EA.lastAction]: new Date().toISOString() });
        await logActivity(cfg, { event: `Account recovered: ${email}`, type: 'Fixed', agent: 'Atlas', details: `Retest ${score}% (${PASS_SCORE}%+). Daily limit back to ${back}.`, emailAccountRecordIds: [acct.id], clientRecordIds: clients, campaignRecordIds: camps, jobId: ctx.job.id });
        await trackClose(ctx.db, restTaskKey(acct.id), `Recovered: retest ${score}%, daily limit back to ${back}`);
        backToWork.push({ accountId: acct.id, email: email || v(af[EA.email]), clientIds: clients, campaignIds: camps });
        await mark('Recovered'); out.recovered.push(`${email} (${score}%)`);
      } else if (action === 'replace') {
        // Step: check the domain blacklist again before replacing.
        const domainId = links(af[EA.domains])[0];
        const d = domainId ? await at.get(DOMAINS, domainId, Object.values(DM)).catch(() => null) : null;
        const dom = d ? v(d.fields[DM.name]) : email.split('@')[1] ?? '';
        const bl = d ? { status: v(d.fields[DM.blacklistStatus]), count: n(d.fields[DM.blacklistCount]), found: v(d.fields[DM.blacklistsFound]), checked: v(d.fields[DM.lastBlacklistCheck]) } : null;
        const blText = bl ? `Domain ${dom}: blacklist ${bl.status || 'unknown'}${bl.count ? ` (${bl.count}: ${bl.found.slice(0, 200)})` : ''}${bl.checked ? `, checked ${bl.checked.slice(0, 10)}` : ''}.` : `Domain ${dom}: no blacklist result on file.`;
        const reason = `Failed the 7-day retest at ${score}% (rested since ${v(af[EA.restStarted]).slice(0, 10)}). ${blText}`;
        const spec = `Replace with 1 new .com domain ($9.99) + 2 Google accounts (Cheap Inboxes). Every domain keeps 2 accounts.`;
        const key = `${acct.id}:${v(tf[PT.testId]) || t.id}:replace`;
        const exists = (await at.list(QUEUE, `{Automation Key}='${key}'`, [SQ.key], 1)).length > 0;
        // One queue record per inbox (the n8n purchase flow reads it); ONE card for all of them (syncReplaceCard below,
        // Alex 2026-12-06: no more one card per inbox).
        if (!exists) {
          await at.create(QUEUE, {
            [SQ.name]: `Replace Domain — ${email}`, [SQ.account]: [acct.id], ...(domainId ? { [SQ.domain]: [domainId] } : {}), ...(clients.length ? { [SQ.client]: clients } : {}),
            [SQ.action]: 'Replace Domain', [SQ.reason]: `${reason}\n${spec}`, [SQ.score]: score, [SQ.failed]: n(af[EA.failedTests]) + 1, [SQ.status]: 'Pending Review',
            [SQ.approve]: false, [SQ.key]: key, [SQ.createdAt]: new Date().toISOString(),
          });
        }
        await at.update(ACCOUNTS, acct.id, { [EA.stage]: 'Replace Domain', [EA.status]: 'Spam', [EA.lastScore]: score, [EA.failedTests]: n(af[EA.failedTests]) + 1, [EA.lastAction]: new Date().toISOString() });
        await logActivity(cfg, { event: `Replacement waiting for approval: ${dom}`, type: 'Waiting for approval', agent: 'Atlas', details: `${reason}\n${spec}`, emailAccountRecordIds: [acct.id], clientRecordIds: clients, campaignRecordIds: camps, jobId: ctx.job.id });
        await mark('Replace Domain'); out.replace.push(`${email} (${score}%)`);
      } else {
        if (action === 'hold') out.held++; else out.ok++;
        await at.update(ACCOUNTS, acct.id, { [EA.lastScore]: score }).catch(() => undefined);
        await mark('No Action');
      }
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 300);
      await mark('Failed', msg).catch(() => undefined); out.failed.push(`${email}: ${msg}`);
    }
  }

  // Recovered inboxes on no sending campaign go back on one (Alex 2026-12-09; stages/recoverAddBack.ts).
  const addedBack = ctx.dryRun || !backToWork.length ? [] : await (await import('./recoverAddBack.js')).addBackRecovered(at, backToWork)
    .catch((e) => [`Could not add recovered inboxes back to a campaign: ${String((e as Error).message ?? e).slice(0, 160)}`]);
  // The one "Replace N domains?" card in Money (Ledger), replacing one card per inbox (Alex 2026-12-06).
  if (!ctx.dryRun && out.replace.length) await (await import('./replaceBatch.js')).syncReplaceCard(at, ctx.db, { cfg }).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'replace card not refreshed', err: String((e as Error).message ?? e).slice(0, 200) })));
  // The one "N inboxes resting · next test <day>" task, refreshed once per run (Alex 2026-11-30).
  if (!ctx.dryRun) await syncRestSummary(ctx.db, at).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'rest task not refreshed', err: String((e as Error).message ?? e).slice(0, 200) })));
  if (!ctx.dryRun && (out.rested.length || out.recovered.length || out.replace.length || out.failed.length)) {
    const list = (xs: string[]) => xs.slice(0, 15).map((x) => `• ${x}`).join('\n') + (xs.length > 15 ? `\n…and ${xs.length - 15} more` : '');
    const lines = [
      `Account health (Atlas), ${tests.length} placement test${tests.length === 1 ? '' : 's'} read:`,
      out.rested.length ? `:zzz: Rested 7 days (under ${PASS_SCORE}%), daily limit 0:\n${list(out.rested)}` : '',
      out.recovered.length ? `:white_check_mark: Recovered, limit restored:\n${list(out.recovered)}` : '',
      addedBack.length ? `:arrows_counterclockwise: Back on a campaign:\n${list(addedBack)}` : '',
      out.replace.length ? `:shopping_trolley: Failed the retest, replacement waiting for your ✅ (one card in Decisions → Money):\n${list(out.replace)}` : '',
      inactive?.marked.length ? `:no_entry: Marked inactive (domain cancelled): ${inactive.marked.length} inbox${inactive.marked.length === 1 ? '' : 'es'}${inactive.inCampaigns.length ? `; ${inactive.inCampaigns.length} on a campaign: Atlas is taking them off (paused, removed, resumed)` : ''}.` : '',
      ...failureLines(out.failed),
    ].filter(Boolean);
    const nFailed = out.failed.length;
    await saveReport(ctx.db, {
      agent: 'Atlas', kind: 'account_health',
      title: `Account health: ${out.rested.length} rested, ${out.recovered.length} recovered, ${out.replace.length} to replace${nFailed ? `, ${nFailed} could not be processed (Riley)` : ''}`,
      body: lines.slice(1).join('\n'), urgent: nFailed > 0, jobId: ctx.job.id, dedupeKey: `account-health:${ctx.job.id}`,
    });
    if (slackReports(cfg)) await alert(alertUrl(cfg), lines.join('\n'));
  }
  return {
    ...out, dryRun: ctx.dryRun,
    message: `${tests.length} placement tests: ${out.rested.length} rested, ${out.recovered.length} recovered, ${out.replace.length} replacement${out.replace.length === 1 ? '' : 's'} waiting for approval, ${out.held} still resting, ${out.ok} fine${out.failed.length ? `, ${out.failed.length} could not be processed` : ''}${ctx.dryRun ? ' (dry run: nothing changed)' : ''}`,
  };
};

/** On ✅ of a replacement decision: tick Approve Purchase on the queue record (n8n prepares the purchase request; the card charge still needs approval there). */
export const approvePurchaseStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  // The one "Replace N domains?" card (Alex 2026-12-06): the first `count` queue records, one per domain, worst first.
  if (Array.isArray(ctx.job.input.queueRecordIds)) return approveBatch(ctx);
  const id = String(ctx.job.input.queueRecordId ?? '');
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) throw new PermanentError('input.queueRecordId is required');
  if (ctx.dryRun) return { message: `Dry run: would tick Approve Purchase on ${id}` };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  await at.update(QUEUE, id, { [SQ.approve]: true, [SQ.status]: 'Approved' });
  const q = await at.get(QUEUE, id, [SQ.account, SQ.client, SQ.name]);
  await logActivity(cfg, { event: `Replacement approved: ${v(q?.fields[SQ.name]).replace(/^Replace Domain — /, '')}`, type: 'Approved', agent: 'Alex', emailAccountRecordIds: links(q?.fields[SQ.account]), clientRecordIds: links(q?.fields[SQ.client]), jobId: ctx.job.id });
  for (const acc of links(q?.fields[SQ.account])) await trackClose(ctx.db, restTaskKey(acc), 'Replacement approved: the purchase request is prepared next');
  return { message: 'Approve Purchase ticked: the purchase request is prepared next (the card is charged only after the final approval in Buy Domains & Inboxes).' };
};

/** ✅ on the one card: tick Approve Purchase on the `count` worst (still waiting), then the card for the rest. */
async function approveBatch(ctx: JobContext) {
  const cfg = ctx.cfg;
  const ids = (ctx.job.input.queueRecordIds as unknown[]).map(String).filter((x) => /^rec[A-Za-z0-9]{14}$/.test(x));
  const count = Math.max(0, Math.min(Number(ctx.job.input.count) || ids.length, ids.length));
  if (!ids.length || !count) throw new PermanentError('input.queueRecordIds is empty');
  if (ctx.dryRun) return { message: `Dry run: would tick Approve Purchase on ${count} of ${ids.length} replacements` };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  let ticked = 0; const skipped: string[] = []; const notOwned: string[] = [];
  // Atlas's last check before any money (Alex 2026-12-06): a domain we already cancelled is never re-bought.
  const cancelled = await cancelledDomains(at);
  for (const id of ids.slice(0, count)) {
    const q = await at.get(QUEUE, id, [SQ.account, SQ.client, SQ.name, SQ.status, SQ.approve]);
    if (!q || q.fields[SQ.approve] || v(q.fields[SQ.status]) !== 'Pending Review') { skipped.push(id); continue; }
    const dom = domainOfEmail(v(q.fields[SQ.name]).replace(/^Replace Domain — /, ''));
    if (cancelled.has(dom)) { notOwned.push(dom); continue; }
    await at.update(QUEUE, id, { [SQ.approve]: true, [SQ.status]: 'Approved' });
    for (const acc of links(q.fields[SQ.account])) await trackClose(ctx.db, restTaskKey(acc), 'Replacement approved: the purchase request is prepared next');
    ticked++;
  }
  await logActivity(cfg, { event: `Replacements approved: ${ticked} domain${ticked === 1 ? '' : 's'}`, type: 'Approved', agent: 'Alex', details: `${ticked} of ${ids.length} waiting, worst first.${skipped.length ? ` ${skipped.length} had moved on already.` : ''}${notOwned.length ? ` ${notOwned.length} skipped: domain already cancelled (${notOwned.slice(0, 5).join(', ')}).` : ''}`, jobId: ctx.job.id });
  // The ones not covered come back on a new card at once.
  const left = await (await import('./replaceBatch.js')).syncReplaceCard(at, ctx.db, { cfg: ctx.cfg }).catch(() => null);
  return { message: `Approve Purchase ticked on ${ticked} domain${ticked === 1 ? '' : 's'} (the card is charged only after the final approval in Buy Domains & Inboxes).${notOwned.length ? ` ${notOwned.length} skipped: domain already cancelled.` : ''}${left?.domains ? ` ${left.domains} more wait on a new card.` : ''}` };
}
