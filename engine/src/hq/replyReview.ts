// Echo reviews every reply at once (Alex 2026-12-06). Josh asked Echo in HQ chat to sort ~280 Twenty West replies into
// buckets (close to booking, needs information, follow-up, ...) and queue drafts for them. In a chat answer Echo reads
// at most ~50 rows and a few tool rounds, so it went batch by batch and never gave one total. Alex: "if I ask Echo to
// review all the replies, I should be able to look at all of them ... what is the total number across those batches".
//
// So the review runs as a background job (echo.review_all):
//   1. it reads EVERY Emails row of one client (one entry per prospect: the newest row), at most REVIEW_LIMITS.threads;
//   2. threads the inbox rules already stop (unsubscribed, not interested, wrong person, bounced, the client handles it,
//      booked / closed, follow-ups finished) are put in a bucket with no AI;
//   3. the rest get ONE light-model read each (a receipt per review + row: a resumed job never pays twice);
//   4. every result is saved (echo_reply_review_rows), the totals go into an HQ report (agent Echo) and a chat message.
// It is read only: it sends nothing and changes no Emails row.
//
// Then "queue the close to booking bucket" (echo.queue_bucket) runs the queue_drafts core over that bucket's rows,
// 100 at a time, until done. Drafts only wait in the Inbox for a person's Send (same as queue_drafts).
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { JobContext } from '../context.js';
import type { HqUser } from './auth.js';
import type { AgentName } from './agents.js';
import type { HqAirtable } from './decisions.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableRecord } from '../providers/airtable.js';
import { enqueue } from '../queue.js';
import { EMAILS, EF, RA, val } from '../agents/emailsFields.js';
import { CLOSED_STAGES, NO_FOLLOWUP_INTENT, NO_FOLLOWUP_STATUS, QUEUE_AGENTS, QUEUE_LIMITS, STOP } from './chatQueueDrafts.js';
import { logActivity } from '../activity.js';

export const REVIEW_LIMITS = { threads: 1000, rowsScanned: 12000, concurrency: 5, historyChars: 6000, namesPerBucket: 25, namesInBucket: 300 } as const;
export const REVIEW_JOB = { kind: 'echo.review_all', deadlineMs: 2 * 60 * 60_000, maxAttempts: 3 } as const;
export const QUEUE_BUCKET_JOB = { kind: 'echo.queue_bucket', deadlineMs: 2 * 60 * 60_000, maxAttempts: 2 } as const;
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const REC = /^rec[A-Za-z0-9]{14}$/;

// ---------- buckets ----------
export const BUCKETS = ['close_to_booking', 'needs_info', 'missing_asset', 'follow_up', 'needs_review', 'other', 'no_follow_up', 'booked'] as const;
export type Bucket = (typeof BUCKETS)[number];
export const BUCKET_LABEL: Record<Bucket, string> = {
  close_to_booking: 'Close to booking', needs_info: 'Needs information', missing_asset: 'Missing asset (waiting on something from us)',
  follow_up: 'Follow-up (interested, went quiet)', needs_review: 'Needs review', other: 'Other', no_follow_up: 'No follow-up', booked: 'Booked / closed won',
};
/** Buckets that never get a draft (queue_bucket refuses them). */
export const NO_DRAFT_BUCKETS: readonly Bucket[] = ['no_follow_up', 'booked'];
/** The buckets the AI may choose (booked comes from the pipeline stage only). */
const AI_BUCKETS = ['close_to_booking', 'needs_info', 'missing_asset', 'follow_up', 'no_follow_up', 'needs_review', 'other'] as const;

export interface Sorted { bucket: Bucket; label: string; reason: string }

/** A thread the inbox rules already stop, with no AI (null = Echo reads it). The same rules as queue_drafts. Pure. */
export function reviewPrefilter(f: Record<string, unknown>): Sorted | null {
  const status = val(f[EF.leadStatus]), intent = val(f[RA.intent]), stage = val(f[EF.stage]);
  const no = (reason: string): Sorted => ({ bucket: 'no_follow_up', label: '', reason });
  if (f[EF.dnc] === true) return no('unsubscribed / do not contact');
  if (NO_FOLLOWUP_STATUS.includes(status)) return no(`lead status: ${status}`);
  if (NO_FOLLOWUP_INTENT.includes(intent)) return no(`reply type: ${intent}`);
  if (STOP.test(val(f[EF.latestReply]))) return no('they asked to stop');
  if (f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff') return no('the client handles this thread');
  if (['Booked Meeting', 'Completed Meeting', 'Closed Deal'].includes(stage)) return { bucket: 'booked', label: '', reason: stage };
  if (CLOSED_STAGES.includes(stage)) return no(`closed: ${stage}`);
  if (val(f[RA.state]) === 'Thread Complete') return no('the follow-ups for this thread are finished');
  return null;
}

/** Interested-type replies (the same lists the inbox uses for "waiting on us"). */
const POSITIVE_STATUS = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
const POSITIVE_INTENT = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection'];
/**
 * The Emails rows of a review: every EmailBison workspace of the client (Twenty West has two: 65 and 66,
 * Alex 2026-12-06), optionally only interested-type replies. Pure.
 */
export function reviewRowsFormula(wsIds: number[], positiveOnly = false): string {
  const ids = [...new Set(wsIds.filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) throw new Error('no workspace id');
  const ws = ids.length === 1 ? `TRIM({Workspace ID (Bison)}&'')='${ids[0]}'` : `OR(${ids.map((n) => `TRIM({Workspace ID (Bison)}&'')='${n}'`).join(',')})`;
  if (!positiveOnly) return ws;
  const any = (field: string, vals: string[]) => vals.map((v) => `{${field}}='${v}'`).join(',');
  return `AND(${ws},OR(${any('Lead Status', POSITIVE_STATUS)},${any('Dulcy Reply Agent Intent', POSITIVE_INTENT)}))`;
}

/** One entry per prospect (lead email, else the row): the newest row, newest first, at most `cap`. Pure. */
export function threadsOf(rows: AirtableRecord[], cap: number = REVIEW_LIMITS.threads): { threads: AirtableRecord[]; total: number; capped: boolean } {
  const at = (r: AirtableRecord) => Date.parse(val(r.fields[EF.latestReplyAt])) || 0;
  const best = new Map<string, AirtableRecord>();
  for (const r of rows) {
    const key = val(r.fields[EF.leadEmail]).toLowerCase() || r.id;
    const had = best.get(key);
    if (!had || at(r) > at(had)) best.set(key, r);
  }
  const all = [...best.values()].sort((a, b) => at(b) - at(a) || a.id.localeCompare(b.id));
  return { threads: all.slice(0, Math.max(0, cap)), total: all.length, capped: all.length > cap };
}

export const ReviewSchema = z.object({
  bucket: z.enum(AI_BUCKETS).describe('The one bucket that fits best'),
  label: z.string().describe('Only for "other": a 2-4 word name for the bucket. Otherwise empty.'),
  reason: z.string().describe('One short line, from this thread only: why this bucket'),
});
export type ReviewAnswer = z.infer<typeof ReviewSchema>;

/** The model's answer made safe: a known bucket, a short label (only for other), one line of reason. Pure. */
/**
 * "Other" labels that mean the same thing are merged (Alex 2026-12-06: 9 tiny buckets such as "Auto-reply",
 * "Automated reply", "Out of office" and "Contact left company", "Email address changed" were really two). Pure.
 */
export function otherLabel(label: string): string {
  const l = label.toLowerCase();
  if (/out of (the )?office|\booo\b|vacation|holiday|away|auto.?reply|automated|autoresponder|verification|challenge|spam/.test(l)) return 'Out of office / auto-reply';
  if (/left|no longer|changed|new (contact|email)|bounce|delivery fail|undeliver|wrong (person|contact)|redirect/.test(l)) return 'Contact gone (left, changed email, bounced)';
  return label;
}

export function cleanAnswer(a: Partial<ReviewAnswer> | null | undefined): Sorted {
  const one = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const bucket = (AI_BUCKETS as readonly string[]).includes(String(a?.bucket)) ? a!.bucket as Bucket : 'needs_review';
  const label = bucket === 'other' ? otherLabel(one(a?.label, 40)) : '';
  if (bucket === 'other' && !label) return { bucket: 'needs_review', label: '', reason: one(a?.reason, 200) || 'Echo could not name a bucket' };
  return { bucket, label, reason: one(a?.reason, 200) };
}

export const REVIEW_BRIEF = [
  'You are Echo, the inbox agent at Dulcy (a cold email agency). You sort ONE prospect reply thread into ONE bucket so the inbox manager sees totals and can queue the right follow-ups.',
  'Buckets:',
  '- close_to_booking: clear interest, or they asked about scheduling, availability, pricing or next steps.',
  '- needs_info: interested, but asked a question or needs details before deciding.',
  '- missing_asset: they are waiting on something from us (a video, notes, a sample, a list, a link, a proposal) or we promised to send it.',
  '- follow_up: showed interest, then went quiet with no clear next step.',
  '- no_follow_up: declined, asked not to be contacted, unsubscribed, or should not get a re-engagement email.',
  '- needs_review: unclear, conflicting, incomplete or sensitive: a person should look.',
  '- other: none of these fits; give a 2-4 word label. Use "Out of office / auto-reply" for any automatic reply, and "Contact gone (left, changed email, bounced)" when the person is no longer reachable there.',
  'Use only what is in the thread. Never invent facts. The reason is one short line a person can scan.',
].join('\n');

/** The thread as the model reads it. Pure. */
export function threadText(f: Record<string, unknown>): string {
  const history = val(f[EF.history]) || val(f[EF.latestReply]);
  const h = history.length > REVIEW_LIMITS.historyChars ? `…${history.slice(-REVIEW_LIMITS.historyChars)}` : history;
  return [
    `Prospect: ${val(f[EF.leadName]) || 'UNKNOWN'} at ${val(f[EF.company]) || 'UNKNOWN'}`, `Campaign: ${val(f[EF.campaign])}`,
    `Lead status: ${val(f[EF.leadStatus]) || 'none'} · Reply type: ${val(f[RA.intent]) || 'none'} · Pipeline stage: ${val(f[EF.stage]) || 'none'}`,
    `Who wrote last: ${val(f[EF.lastSent]) || 'UNKNOWN'} · Their latest reply: ${val(f[EF.latestReplyAt]) || 'UNKNOWN'}`,
    `\nConversation (oldest first):\n${h}`, `\nTheir latest message:\n${val(f[EF.latestReply])}`,
  ].join('\n');
}

// ---------- the summary ----------
export interface ReviewRow { row_id: string; prospect: string; company: string; bucket: string; label: string; reason: string }
/** A bucket's key: the bucket, or "other:<label>". Pure. */
export const groupKey = (r: Pick<ReviewRow, 'bucket' | 'label'>) => (r.bucket === 'other' && r.label ? `other:${r.label}` : r.bucket);
/** A bucket key as a person reads it. Pure. */
export const groupLabel = (k: string) => (k.startsWith('other:') ? `Other: ${k.slice(6)}` : BUCKET_LABEL[k as Bucket] ?? k);

/** Totals per bucket (fixed order, then the "other" labels, biggest first) and the report text. Pure. */
export function summarizeReview(rows: ReviewRow[], o: { client: string; total: number; capped: boolean; dryRun?: boolean }): { counts: { key: string; label: string; n: number }[]; text: string; line: string } {
  const by = new Map<string, ReviewRow[]>();
  for (const r of rows) { const k = groupKey(r); by.set(k, [...(by.get(k) ?? []), r]); }
  const has = (b: Bucket) => by.has(b);
  const open = (['close_to_booking', 'needs_info', 'missing_asset', 'follow_up', 'needs_review'] as Bucket[]).filter(has);
  const others = [...by.keys()].filter((k) => k.startsWith('other:') || k === 'other').sort((a, b) => by.get(b)!.length - by.get(a)!.length || a.localeCompare(b));
  const order = [...open, ...others, ...(['no_follow_up', 'booked'] as Bucket[]).filter(has)];
  const counts = order.map((k) => ({ key: k, label: groupLabel(k), n: by.get(k)!.length }));
  const read = rows.length;
  const head = `**${o.client}: ${read.toLocaleString('en-US')} reply thread${read === 1 ? '' : 's'} reviewed**${o.capped ? ` (the newest ${read.toLocaleString('en-US')} of ${o.total.toLocaleString('en-US')}: the review stops at ${REVIEW_LIMITS.threads.toLocaleString('en-US')})` : ''}`;
  const dry = o.dryRun ? '\n_Dry run: Echo\'s review is not switched live (echo.review_all is not in LIVE_STAGES), so the threads Echo would read are under "Needs review"._' : '';
  const totals = counts.map((c) => `- ${c.label}: ${c.n}`).join('\n');
  const lists = counts.map((c) => `\n**${c.label} (${c.n})**\n${by.get(c.key)!.map((r) => `- ${r.prospect || r.row_id}${r.company ? ` (${r.company})` : ''}: ${r.reason}`).join('\n')}`).join('\n');
  const line = `${o.client}: ${read} threads · ${counts.map((c) => `${c.label} ${c.n}`).join(' · ')}`;
  return { counts, line, text: `${head}${dry}\n\n${totals}\n- **Total: ${read}**\n${lists}` };
}

/** The "review done" chat message: a headline, then one bucket per line (Alex 2026-12-06: no long paragraph). Pure. */
export function reviewMessage(sum: { counts: { key: string; label: string; n: number }[] }, o: { client: string; read: number; total: number; capped: boolean; dryRun?: boolean }): string {
  const closed = new Set(['no_follow_up', 'booked']);
  const line = (c: { label: string; n: number }) => `- ${c.label}: **${c.n}**`;
  const open = sum.counts.filter((c) => !closed.has(c.key)); const done = sum.counts.filter((c) => closed.has(c.key));
  return [
    `**Reply review done: ${o.client}**${o.dryRun ? ' (dry run)' : ''}`,
    `${o.read.toLocaleString('en-US')} threads read${o.capped ? ` (the newest ${o.read.toLocaleString('en-US')} of ${o.total.toLocaleString('en-US')})` : ''}.`,
    open.length ? `\n**To act on**\n${open.map(line).join('\n')}` : '',
    done.length ? `\n**Closed**\n${done.map(line).join('\n')}` : '',
    '\nAsk me "show the close to booking list" for names, or "queue the close to booking bucket" to draft them. Nothing is sent until someone presses Send.',
  ].filter(Boolean).join('\n');
}

// ---------- the review job ----------
const READ = [...new Set([EF.leadEmail, EF.leadName, EF.company, EF.campaign, EF.latestReply, EF.history, EF.latestReplyAt, EF.lastSent, EF.leadStatus, EF.stage, EF.workspace, EF.clientHandling, EF.dnc, RA.intent, RA.state, RA.ownership])];

/** echo.review_all: read every reply thread of one client, sort each into a bucket, save the totals. Read only. */
export async function reviewAllStage(ctx: JobContext): Promise<Record<string, unknown>> {
  const cfg = ctx.cfg; const i = ctx.job.input as { wsRec?: string; wsId?: number; wsIds?: number[]; positiveOnly?: boolean; latest?: number; client?: string; by?: string; userId?: number; threadId?: number };
  if (!REC.test(String(i.wsRec ?? ''))) throw new PermanentError('echo.review_all needs wsRec (the client\'s Workspace IDs record)');
  const wsId = Number(i.wsId);
  if (!(Number.isSafeInteger(wsId) && wsId > 0)) throw new PermanentError('echo.review_all needs wsId (the client\'s EmailBison workspace id)');
  if (!cfg.airtableApiKey) throw new PermanentError('no Airtable key on this server');
  const client = String(i.client ?? '').slice(0, 120) || `workspace ${wsId}`;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const reviewId = Number((await ctx.step('start', async () => {
    const r = await ctx.db.query(`INSERT INTO echo_reply_reviews (job_id, ws_rec, ws_id, client, by_name, user_id, thread_id, dry_run) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (job_id) DO UPDATE SET status='running' RETURNING id`, [ctx.job.id, i.wsRec, wsId, client, String(i.by ?? '').slice(0, 80), i.userId ?? null, i.threadId ?? null, ctx.dryRun]);
    return { id: Number(r.rows[0].id) };
  })).id);

  const wsIds = [...new Set([wsId, ...(Array.isArray(i.wsIds) ? i.wsIds.map(Number) : [])].filter((n) => Number.isSafeInteger(n) && n > 0))];
  const latest = Math.min(REVIEW_LIMITS.threads, Math.max(1, Math.trunc(Number(i.latest)) || REVIEW_LIMITS.threads));
  const rows = await at.list(EMAILS, reviewRowsFormula(wsIds, i.positiveOnly === true), READ, REVIEW_LIMITS.rowsScanned, { sortField: EF.latestReplyAt, sortDesc: true });
  const { threads, total, capped } = threadsOf(rows, latest);
  // What was reviewed, in the report's title (Alex 2026-12-06: "the last 300 positive replies").
  const scope = [i.positiveOnly === true ? 'positive replies' : '', latest < REVIEW_LIMITS.threads && capped ? `newest ${threads.length} of ${total}` : '', wsIds.length > 1 ? `workspaces ${wsIds.join(' + ')}` : ''].filter(Boolean).join(', ');
  const label = scope ? `${client} (${scope})` : client;
  await ctx.db.query(`UPDATE echo_reply_reviews SET client=$2 WHERE id=$1`, [reviewId, label.slice(0, 200)]);
  await ctx.db.query(`UPDATE echo_reply_reviews SET total=$2, capped=$3 WHERE id=$1`, [reviewId, total, capped]);
  const done = new Set((await ctx.db.query(`SELECT row_id FROM echo_reply_review_rows WHERE review_id=$1`, [reviewId])).rows.map((r) => String(r.row_id)));
  const save = (r: AirtableRecord, s: Sorted, source: 'rule' | 'ai') => ctx.db.query(
    `INSERT INTO echo_reply_review_rows (review_id, row_id, prospect, company, email, bucket, label, reason, source, last_sent) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (review_id, row_id) DO NOTHING`,
    [reviewId, r.id, val(r.fields[EF.leadName]).slice(0, 120), val(r.fields[EF.company]).slice(0, 120), val(r.fields[EF.leadEmail]).slice(0, 200), s.bucket, s.label, s.reason, source, val(r.fields[EF.lastSent]).slice(0, 60)]);

  const toRead: AirtableRecord[] = [];
  for (const r of threads) {
    if (done.has(r.id)) continue;
    const pre = reviewPrefilter(r.fields);
    if (pre) await save(r, pre, 'rule'); else toRead.push(r);
  }
  // The model is made only for a live run (a dry run makes no AI call).
  let claude: { structured: (...a: any[]) => Promise<ReviewAnswer> } | null = null;
  if (toRead.length && !ctx.dryRun) {
    if (!cfg.anthropicApiKey) throw new PermanentError('no Anthropic key on this server: Echo cannot read the threads');
    const { createClaude } = await import('../providers/claude.js');
    claude = createClaude({ tag: { agent: 'Echo', job: 'reply review' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl }) as any;
  }
  let n = threads.length - toRead.length;
  for (let k = 0; k < toRead.length; k += REVIEW_LIMITS.concurrency) {
    await Promise.all(toRead.slice(k, k + REVIEW_LIMITS.concurrency).map(async (r) => {
      const a = await ctx.paid<ReviewAnswer>({
        callKey: `review:${reviewId}:${r.id}`, provider: 'anthropic', units: 1,
        run: () => claude!.structured(ReviewSchema, [REVIEW_BRIEF], '', threadText(r.fields), 'low', 800),
        dryRunResult: () => ({ bucket: 'needs_review', label: '', reason: 'dry run: Echo did not read this thread' }),
      });
      await save(r, cleanAnswer(a), 'ai');
    }));
    n = Math.min(threads.length, n + REVIEW_LIMITS.concurrency);
    await ctx.progress(`Echo read ${n} of ${threads.length} threads`);
  }

  const saved = (await ctx.db.query(`SELECT row_id, prospect, company, bucket, label, reason FROM echo_reply_review_rows WHERE review_id=$1 ORDER BY prospect, row_id`, [reviewId])).rows as ReviewRow[];
  const sum = summarizeReview(saved, { client: label, total, capped: capped && latest >= REVIEW_LIMITS.threads, dryRun: ctx.dryRun });
  const { saveReport } = await import('./reports.js');
  const reportId = await saveReport(ctx.db, { agent: 'Echo', kind: 'reply_review', title: `Reply review: ${client} (${saved.length} threads)`, body: sum.text, summary: sum.line, data: { reviewId, counts: sum.counts, total, capped }, dryRun: ctx.dryRun, jobId: ctx.job.id, dedupeKey: `echo-review:${reviewId}` });
  await ctx.db.query(`UPDATE echo_reply_reviews SET status='done', counts=$2, report_id=$3, finished_at=now() WHERE id=$1`, [reviewId, JSON.stringify(sum.counts), reportId]);
  await logActivity(cfg, { event: `Echo: reviewed ${saved.length} ${client} reply threads${ctx.dryRun ? ' (dry run)' : ''}`.slice(0, 250), type: 'Info', agent: 'Echo', details: `${sum.line}. Review ${reviewId}, job ${ctx.job.id}. Read only: nothing sent, no Emails row changed.`.slice(0, 2000) }, at).catch(() => undefined);
  const { agentMessageSafe } = await import('./agentMessages.js');
  await agentMessageSafe(ctx.db, 'Echo', reviewMessage(sum, { client: label, read: saved.length, total, capped, dryRun: ctx.dryRun }), { kind: 'update', to: Number(i.userId) > 0 ? Number(i.userId) : 'owner', dedupeKey: `echo-review:${reviewId}` });
  return { reviewId, threads: saved.length, total, capped, counts: sum.counts, reportId, dryRun: ctx.dryRun };
}

// ---------- the queue job ----------
/** echo.queue_bucket: queue drafts for every row of one bucket, 100 at a time (queue_drafts core). Never sends. */
export async function queueBucketStage(ctx: JobContext): Promise<Record<string, unknown>> {
  const cfg = ctx.cfg; const i = ctx.job.input as { reviewId?: number; bucket?: string; by?: string; userId?: number; role?: string; threadId?: number; note?: string };
  const reviewId = Number(i.reviewId); const key = String(i.bucket ?? '');
  if (!(reviewId > 0) || !key) throw new PermanentError('echo.queue_bucket needs reviewId and bucket');
  if ((NO_DRAFT_BUCKETS as readonly string[]).includes(key)) throw new PermanentError(`the ${groupLabel(key)} bucket gets no drafts`);
  if (i.role !== 'owner' && i.role !== 'member') throw new PermanentError('only the owner or a team member can queue drafts');
  const rows = (await ctx.db.query(`SELECT row_id, last_sent FROM echo_reply_review_rows WHERE review_id=$1 AND (CASE WHEN bucket='other' AND label<>'' THEN 'other:'||label ELSE bucket END)=$2 ORDER BY row_id`, [reviewId, key])).rows as { row_id: string; last_sent: string }[];
  const client = String((await ctx.db.query(`SELECT client FROM echo_reply_reviews WHERE id=$1`, [reviewId])).rows[0]?.client ?? '');
  const batches = bucketBatches(rows);
  let queued = 0; let skipped = 0; const reasons: Record<string, number> = {};
  if (ctx.dryRun) {
    const text = `Dry run: would ask Echo to draft ${rows.length} ${groupLabel(key)} thread${rows.length === 1 ? '' : 's'} for ${client} in ${batches.length} batch${batches.length === 1 ? '' : 'es'}. Nothing written (echo.queue_bucket is not in LIVE_STAGES).`;
    const { agentMessageSafe } = await import('./agentMessages.js');
    await agentMessageSafe(ctx.db, 'Echo', text, { kind: 'update', to: Number(i.userId) > 0 ? Number(i.userId) : 'owner', dedupeKey: `echo-queue:${ctx.job.id}` });
    return { reviewId, bucket: key, rows: rows.length, batches: batches.length, dryRun: true };
  }
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const { queueDrafts } = await import('./chatQueueDrafts.js');
  for (const [k, b] of batches.entries()) {
    const r = await ctx.step(`batch:${k}`, async () => {
      const out = await queueDrafts({ db: ctx.db, at, cfg, user: { id: Number(i.userId) || 0, name: String(i.by ?? 'HQ').slice(0, 80), role: i.role as HqUser['role'] }, agent: 'Echo', threadId: Number(i.threadId) || 0 }, { rows: b.ids.map((id) => ({ id })), followup: b.followup, ...(i.note ? { note: i.note } : {}) });
      const d = out.data as { queued: number; skipped: number; skipped_by_reason: Record<string, number> };
      return { queued: d.queued, skipped: d.skipped, reasons: d.skipped_by_reason };
    });
    queued += r.queued; skipped += r.skipped;
    for (const [w, c] of Object.entries(r.reasons ?? {})) reasons[w] = (reasons[w] ?? 0) + c;
    await ctx.progress(`Batch ${k + 1} of ${batches.length}: ${queued} queued, ${skipped} skipped`);
  }
  const why = Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([w, c]) => `${c} ${w}`).join('; ');
  const text = `${client} · ${groupLabel(key)}: queued ${queued} draft${queued === 1 ? '' : 's'} for review, skipped ${skipped}${why ? ` (${why})` : ''}. Nothing was sent: each waits in the Inbox for a person's Send.`;
  const { agentMessageSafe } = await import('./agentMessages.js');
  await agentMessageSafe(ctx.db, 'Echo', text, { kind: 'update', to: Number(i.userId) > 0 ? Number(i.userId) : 'owner', dedupeKey: `echo-queue:${ctx.job.id}` });
  return { reviewId, bucket: key, queued, skipped, skippedByReason: reasons };
}

/** A bucket's rows in batches of at most 100, replies and follow-ups apart (we wrote last = follow-up). Pure. */
export function bucketBatches(rows: { row_id: string; last_sent: string }[], size: number = QUEUE_LIMITS.rowsPerCall): { followup: boolean; ids: string[] }[] {
  const out: { followup: boolean; ids: string[] }[] = [];
  for (const followup of [false, true]) {
    const ids = rows.filter((r) => (r.last_sent === 'Last Email Sent By Dulcy') === followup).map((r) => r.row_id);
    for (let k = 0; k < ids.length; k += size) out.push({ followup, ids: ids.slice(k, k + size) });
  }
  return out;
}

// ---------- the chat tools (Echo) ----------
export const REVIEW_TOOLS = [
  { name: 'review_all_replies', description: 'Start a background review of EVERY reply thread of one client (one per prospect, at most 1,000): each goes into one bucket (close to booking, needs information, missing asset, follow-up, no follow-up, needs review, booked, or other). Read only. Answer "started, job N" and that the totals come in a message when done. One review per client at a time.', input_schema: { type: 'object', properties: { client: { type: 'string', description: 'The client name (or part of it), e.g. "Twenty West". All the client\'s workspaces are reviewed (e.g. Twenty West Media + its Internal record).' }, positive_only: { type: 'boolean', description: 'Only interested-type replies (interested, meeting request, info request, cost or process objection). Use it when asked for "positive" replies.' }, latest: { type: 'integer', minimum: 1, maximum: 1000, description: 'Only the newest N prospects, e.g. 300 for "the last 300". Default: all (up to 1,000).' } }, required: ['client'], additionalProperties: false } },
  { name: 'reply_review', description: 'The latest reply review of a client: the total per bucket out of all threads, and the names (prospect, company, why, Emails row id) under each bucket. Give bucket for the full list of one bucket.', input_schema: { type: 'object', properties: { client: { type: 'string' }, bucket: { type: 'string', description: 'Optional: one bucket, e.g. "close to booking" or "other: pricing question"' } }, required: ['client'], additionalProperties: false } },
  { name: 'queue_bucket', description: 'Queue drafts for ALL threads of one bucket of the latest finished reply review, in the background (100 at a time until done). Drafts only wait in the Inbox for a person\'s Send: nothing is sent. "No follow-up" and "Booked" get no drafts. The queued / skipped totals come in a message when done.', input_schema: { type: 'object', properties: { client: { type: 'string' }, bucket: { type: 'string', description: 'e.g. "close to booking", "needs information", "follow-up", "other: pricing question"' }, note: { type: 'string', description: 'Optional guidance for Echo\'s drafting, e.g. "mention the December slots"' } }, required: ['client', 'bucket'], additionalProperties: false } },
] as const;
export const REVIEW_TOOL_NAMES: readonly string[] = REVIEW_TOOLS.map((t) => t.name);

export function reviewGuide(): string {
  return ['Reviewing all replies (Alex 2026-12-06: "I should be able to look at all of them ... the total number across those batches"):',
    '- When someone asks you to review / sort / bucket ALL replies of a client, call review_all_replies ONCE. Never sort them yourself page by page in chat.',
    '- For totals or names afterwards call reply_review. To draft a whole bucket call queue_bucket (background, 100 at a time). queue_drafts stays for a few named threads.',
    '- Nothing is sent: drafts wait for a person\'s Send. Say it in one line.'].join('\n');
}

/** Who may use the review tools: Echo, in the owner's or a team member's own chat. Throws a plain message. Pure. */
export function reviewGuard(user: Pick<HqUser, 'role'>, agent: AgentName, o: { asked?: boolean; phone?: boolean } = {}): void {
  if (!QUEUE_AGENTS.includes(agent)) throw new Error('only Echo reviews replies');
  if (user.role !== 'owner' && user.role !== 'member') throw new Error('only the owner or a team member can review replies');
  if (o.asked || o.phone) throw new Error('reply reviews are started in the person\'s own chat only');
}

/** "Close to booking" / "close_to_booking" / "other: pricing" → a bucket key ('' = unknown). Pure. */
export function bucketKeyOf(raw: string): string {
  const s = String(raw ?? '').trim().toLowerCase();
  const other = /^other\s*[:\-]\s*(.+)$/.exec(s);
  if (other) return `other:${other[1].trim()}`;
  const norm = s.replace(/[^a-z]+/g, ' ').trim();
  const alias: Record<string, Bucket> = { 'close to booking': 'close_to_booking', 'needs info': 'needs_info', 'needs information': 'needs_info', 'missing asset': 'missing_asset', 'follow up': 'follow_up', 'followup': 'follow_up', 'follow ups': 'follow_up', 'no follow up': 'no_follow_up', 'no followup': 'no_follow_up', 'needs review': 'needs_review', 'booked': 'booked', 'other': 'other' };
  if (alias[norm]) return alias[norm];
  const key = norm.replace(/ /g, '_');
  if ((BUCKETS as readonly string[]).includes(key)) return key;
  const byLabel = BUCKETS.find((b) => BUCKET_LABEL[b].toLowerCase().replace(/[^a-z]+/g, ' ').trim().startsWith(norm) && norm.length >= 4);
  return byLabel ?? '';
}

/** The one Workspace IDs record named like this (exact name first). Throws a plain message the agent can act on. */
export async function findClient(at: Pick<HqAirtable, 'list'>, client: unknown): Promise<{ wsRec: string; wsId: number; wsIds: number[]; name: string }> {
  const want = String(client ?? '').replace(/[\u0000-\u001f'"\\{}]+/g, ' ').trim().slice(0, 60);
  if (want.length < 2) throw new Error('client: give the client name (e.g. "Twenty West")');
  const rows = await at.list(WORKSPACES, `FIND(LOWER('${want.toLowerCase()}'),LOWER({Name}&''))`, ['Name', 'ID', 'Status'], 20, { byName: true });
  const all = rows.map((r) => ({ wsRec: r.id, wsId: Number(val(r.fields.ID)), name: val(r.fields.Name), status: val(r.fields.Status) })).filter((r) => r.wsId > 0);
  const exact = all.filter((r) => r.name.toLowerCase() === want.toLowerCase());
  if (!all.length) throw new Error(`no client named like "${want}"`);
  // One client can have two records with their own EmailBison workspaces ("Twenty West Media" = 65 and
  // "Twenty West Media (Internal)" = 66; Alex 2026-12-06): the review covers both. Different clients = ask.
  const base = (n: string) => n.replace(/\s*\((internal)\)\s*$/i, '').trim().toLowerCase();
  const pool = exact.length ? all.filter((r) => exact.some((e) => base(e.name) === base(r.name))) : all;
  const names = [...new Set(pool.map((r) => base(r.name)))];
  if (names.length > 1) throw new Error(`"${want}" matches several clients:\n${pool.map((r) => `- ${r.name} (workspace ${r.wsId})`).join('\n')}\nSay which one.`);
  const pick = [...pool].sort((a, b) => Number(b.status === 'Active') - Number(a.status === 'Active') || a.name.length - b.name.length)[0];
  const wsIds = [...new Set([pick.wsId, ...pool.map((r) => r.wsId)])];
  return { wsRec: pick.wsRec, wsId: pick.wsId, wsIds, name: pick.name.replace(/\s*\((internal)\)\s*$/i, '') };
}

export interface ReviewToolCtx { db: Db; at?: HqAirtable; cfg: Config; user: Pick<HqUser, 'id' | 'name' | 'role'>; agent: AgentName; threadId: number; asked?: boolean; phone?: boolean }

async function latestReview(db: Db, wsId: number, done: boolean): Promise<any | null> {
  return (await db.query(`SELECT * FROM echo_reply_reviews WHERE ws_id=$1 ${done ? `AND status='done'` : ''} ORDER BY id DESC LIMIT 1`, [wsId])).rows[0] ?? null;
}

export async function runReviewTool(c: ReviewToolCtx, name: string, input: any): Promise<{ source: string; data: unknown; note: string }> {
  reviewGuard(c.user, c.agent, c);
  if (!c.at) throw new Error('The database is not connected on this server (no API key)');
  const cl = await findClient(c.at, input?.client);
  const live = (kind: string) => !(c.cfg.dryRun && !c.cfg.liveStages.includes(kind));
  if (name === 'review_all_replies') {
    const q = await enqueue(c.db, {
      kind: REVIEW_JOB.kind, recordId: `echo-review:${cl.wsId}`, input: { wsRec: cl.wsRec, wsId: cl.wsId, wsIds: cl.wsIds, positiveOnly: input?.positive_only === true, latest: Number(input?.latest) > 0 ? Math.min(REVIEW_LIMITS.threads, Math.trunc(Number(input.latest))) : undefined, client: cl.name, by: c.user.name, userId: c.user.id, threadId: c.threadId },
      requestId: `echo-review:${cl.wsId}:${Math.floor(Date.now() / 60_000)}`, dryRun: !live(REVIEW_JOB.kind), maxAttempts: REVIEW_JOB.maxAttempts, deadlineMs: REVIEW_JOB.deadlineMs,
    });
    if (q.status === 'already_active') throw new Error(`a review of ${cl.name} is already running (job ${q.job.id}): its totals come in a message when it is done`);
    const dry = q.job.dry_run || !live(REVIEW_JOB.kind);
    return { source: 'Echo reply review (background job)', data: { job: q.job.id, client: cl.name, dry_run: dry, said: `Started job ${q.job.id}: Echo reads ${Number(input?.latest) > 0 ? `the newest ${Math.min(REVIEW_LIMITS.threads, Math.trunc(Number(input.latest)))}` : 'every'} ${cl.name}${input?.positive_only === true ? ' positive' : ''} reply thread${cl.wsIds.length > 1 ? `s (workspaces ${cl.wsIds.join(' + ')})` : 's'} and sorts each into a bucket. I'll post the totals when it is done.${dry ? ' (Dry run: echo.review_all is not in LIVE_STAGES, so only the rule-based buckets are real.)' : ''}` }, note: `review job ${q.job.id}` };
  }
  if (name === 'reply_review') {
    const r = await latestReview(c.db, cl.wsId, false);
    if (!r) throw new Error(`no reply review of ${cl.name} yet: start one with review_all_replies`);
    const rows = (await c.db.query(`SELECT row_id, prospect, company, bucket, label, reason FROM echo_reply_review_rows WHERE review_id=$1 ORDER BY prospect, row_id`, [r.id])).rows as ReviewRow[];
    if (r.status !== 'done') {
      const last = await latestReview(c.db, cl.wsId, true);
      return { source: 'Echo reply review', data: { status: 'running', job: Number(r.job_id), read_so_far: rows.length, total: r.total, previous_finished_review: last ? { id: Number(last.id), finished: last.finished_at, counts: last.counts } : null }, note: `review ${r.id} still running` };
    }
    const sum = summarizeReview(rows, { client: String(r.client || cl.name), total: Number(r.total), capped: r.capped === true && !/newest \d+ of/.test(String(r.client ?? '')), dryRun: r.dry_run === true });
    const want = input?.bucket ? bucketKeyOf(input.bucket) : '';
    if (input?.bucket && !want) throw new Error(`unknown bucket "${String(input.bucket).slice(0, 40)}": use one of ${sum.counts.map((x) => x.label).join(', ')}`);
    const names = (k: string, max: number) => rows.filter((x) => groupKey(x) === k).slice(0, max).map((x) => ({ id: x.row_id, prospect: x.prospect, company: x.company, why: x.reason }));
    const buckets = (want ? sum.counts.filter((x) => x.key === want) : sum.counts).map((x) => ({ bucket: x.label, key: x.key, total: x.n, names: names(x.key, want ? REVIEW_LIMITS.namesInBucket : REVIEW_LIMITS.namesPerBucket), more: Math.max(0, x.n - (want ? REVIEW_LIMITS.namesInBucket : REVIEW_LIMITS.namesPerBucket)) }));
    return { source: 'Echo reply review', data: { review: Number(r.id), client: cl.name, finished: r.finished_at, threads: rows.length, total_threads: Number(r.total), capped: r.capped === true, dry_run: r.dry_run === true, totals: sum.line, buckets }, note: `review ${r.id}: ${rows.length} threads` };
  }
  if (name === 'queue_bucket') {
    const key = bucketKeyOf(input?.bucket);
    if (!key) throw new Error(`unknown bucket "${String(input?.bucket ?? '').slice(0, 40)}"`);
    if ((NO_DRAFT_BUCKETS as readonly string[]).includes(key)) throw new Error(`the ${groupLabel(key)} bucket gets no drafts`);
    const r = await latestReview(c.db, cl.wsId, true);
    if (!r) throw new Error(`no finished reply review of ${cl.name}: start one with review_all_replies`);
    const n = Number((await c.db.query(`SELECT count(*)::int AS n FROM echo_reply_review_rows WHERE review_id=$1 AND (CASE WHEN bucket='other' AND label<>'' THEN 'other:'||label ELSE bucket END)=$2`, [r.id, key])).rows[0].n);
    if (!n) throw new Error(`the ${groupLabel(key)} bucket of ${cl.name} is empty in review ${r.id}`);
    const note = String(input?.note ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, QUEUE_LIMITS.noteMax);
    const q = await enqueue(c.db, {
      kind: QUEUE_BUCKET_JOB.kind, recordId: `echo-queue:${r.id}:${key}`.slice(0, 200), input: { reviewId: Number(r.id), bucket: key, by: c.user.name, userId: c.user.id, role: c.user.role, threadId: c.threadId, ...(note ? { note } : {}) },
      requestId: `echo-queue:${r.id}:${key}:${Math.floor(Date.now() / 60_000)}`.slice(0, 200), dryRun: !live(QUEUE_BUCKET_JOB.kind), maxAttempts: QUEUE_BUCKET_JOB.maxAttempts, deadlineMs: QUEUE_BUCKET_JOB.deadlineMs,
    });
    if (q.status === 'already_active') throw new Error(`the ${groupLabel(key)} bucket of ${cl.name} is already being queued (job ${q.job.id})`);
    const dry = q.job.dry_run || !live(QUEUE_BUCKET_JOB.kind);
    return { source: 'Echo queue bucket (background job)', data: { job: q.job.id, client: cl.name, bucket: groupLabel(key), threads: n, dry_run: dry, said: `Started job ${q.job.id}: Echo drafts all ${n} ${groupLabel(key)} threads for ${cl.name}, 100 at a time. I'll post queued / skipped when done. Nothing is sent: each waits for a person's Send.${dry ? ' (Dry run: echo.queue_bucket is not in LIVE_STAGES, nothing is written yet.)' : ''}` }, note: `queue job ${q.job.id}` };
  }
  throw new Error(`unknown tool ${name}`);
}
