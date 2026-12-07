// Echo reviews every reply at once (Alex 2026-12-06): the rule buckets, the thread dedupe, the totals, the tool guards,
// and the background job in a dry run (a fake Airtable, no AI call, nothing sent, no Emails row changed).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue } from '../src/queue.js';
import { JobContext } from '../src/context.js';
import { EMAILS, EF, RA } from '../src/agents/emailsFields.js';
import {
  reviewPrefilter, threadsOf, reviewRowsFormula, findClient, otherLabel, reviewMessage, cleanAnswer, summarizeReview, bucketBatches, bucketKeyOf, reviewGuard, runReviewTool, reviewAllStage, queueBucketStage,
  REVIEW_JOB, QUEUE_BUCKET_JOB, type ReviewRow,
} from '../src/hq/replyReview.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

// ---------- pure parts ----------
test('"Other" labels that mean the same are merged into two (Alex 2026-12-06)', () => {
  for (const l of ['Out of office', 'Auto-reply only', 'Auto-reply', 'Automated reply', 'Auto-reply verification', 'Spam verification challenge']) assert.equal(otherLabel(l), 'Out of office / auto-reply', l);
  for (const l of ['Contact left company', 'Email address changed', 'Bounced delivery failure', 'New contact email', 'Auto-reply redirect'].slice(0, 4)) assert.equal(otherLabel(l), 'Contact gone (left, changed email, bounced)', l);
  assert.equal(otherLabel('Partnership pitch'), 'Partnership pitch');
});

test('The "review done" message is a headline + one bucket per line, never one long line (Alex 2026-12-06)', () => {
  const m = reviewMessage({ counts: [{ key: 'close_to_booking', label: 'Close to booking', n: 5 }, { key: 'other:Out of office / auto-reply', label: 'Other: Out of office / auto-reply', n: 90 }, { key: 'no_follow_up', label: 'No follow-up', n: 814 }] }, { client: 'Twenty West Media (positive replies)', read: 300, total: 640, capped: true });
  assert.match(m, /^\*\*Reply review done: Twenty West Media \(positive replies\)\*\*\n300 threads read \(the newest 300 of 640\)\./);
  assert.match(m, /\*\*To act on\*\*\n- Close to booking: \*\*5\*\*\n- Other: Out of office \/ auto-reply: \*\*90\*\*/);
  assert.match(m, /\*\*Closed\*\*\n- No follow-up: \*\*814\*\*/);
  assert.doesNotMatch(m, / · /);
});

test('Twenty West: both workspaces (65 + 66) are reviewed; positive only and the newest N (Alex 2026-12-06)', async () => {
  assert.equal(reviewRowsFormula([65]), "TRIM({Workspace ID (Bison)}&'')='65'");
  assert.equal(reviewRowsFormula([65, 66, 65]), "OR(TRIM({Workspace ID (Bison)}&'')='65',TRIM({Workspace ID (Bison)}&'')='66')");
  const pos = reviewRowsFormula([65, 66], true);
  assert.match(pos, /^AND\(OR\(.*'66'\),OR\(\{Lead Status\}='Interested'/);
  assert.match(pos, /\{Dulcy Reply Agent Intent\}='Process Objection'\)\)$/);
  assert.throws(() => reviewRowsFormula([]), /no workspace/);
  const two = await findClient(fakeWs([WS('Twenty West Media', 65), WS('Twenty West Media (Internal)', 66, 'Inactive')]), 'Twenty West');
  assert.deepEqual([two.wsId, two.wsIds, two.name], [65, [65, 66], 'Twenty West Media']);
  await assert.rejects(findClient(fakeWs([WS('Acme Spa', 1), WS('Acme Dental', 2)]), 'Acme'), /matches several clients/);
  // The newest N prospects only.
  const rows = [1, 2, 3, 4].map((n) => ({ id: `recEM${String(n).padStart(12, '0')}`, fields: { [EF.leadEmail]: `p${n}@a.com`, [EF.latestReplyAt]: `2026-12-0${n}T10:00:00.000Z` } }));
  const t = threadsOf(rows as any, 2);
  assert.deepEqual([t.threads.map((r) => r.id.slice(-1)), t.total, t.capped], [['4', '3'], 4, true]);
});

test('reviewPrefilter: the inbox rules bucket a thread with no AI', () => {
  assert.equal(reviewPrefilter({ [EF.dnc]: true })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [EF.leadStatus]: 'Not Interested' })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [RA.intent]: 'Do Not Contact' })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [EF.latestReply]: 'Please remove me from your list' })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [EF.clientHandling]: true })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [RA.ownership]: 'Handoff' })?.bucket, 'no_follow_up');
  assert.deepEqual(reviewPrefilter({ [EF.stage]: 'Booked Meeting' }), { bucket: 'booked', label: '', reason: 'Booked Meeting' });
  assert.equal(reviewPrefilter({ [EF.stage]: 'Lost' })?.bucket, 'no_follow_up');
  assert.equal(reviewPrefilter({ [RA.state]: 'Thread Complete' })?.bucket, 'no_follow_up');
  // An interested thread is left for Echo to read.
  assert.equal(reviewPrefilter({ [EF.leadStatus]: 'Interested', [EF.latestReply]: 'What does it cost?', [EF.stage]: 'New Interested' }), null);
});

test('threadsOf: one entry per prospect (the newest row), newest first, capped', () => {
  const r = (id: string, email: string, at: string) => ({ id, fields: { [EF.leadEmail]: email, [EF.latestReplyAt]: at } });
  const rows = [r('rec1', 'A@x.com', '2026-12-01T10:00:00Z'), r('rec2', 'a@x.com', '2026-12-03T10:00:00Z'), r('rec3', 'b@x.com', '2026-12-02T10:00:00Z'), r('rec4', '', '2026-11-30T10:00:00Z')];
  const all = threadsOf(rows as any, 10);
  assert.deepEqual(all.threads.map((t) => t.id), ['rec2', 'rec3', 'rec4']);
  assert.equal(all.total, 3); assert.equal(all.capped, false);
  const two = threadsOf(rows as any, 2);
  assert.deepEqual(two.threads.map((t) => t.id), ['rec2', 'rec3']);
  assert.equal(two.total, 3); assert.equal(two.capped, true);
});

test('cleanAnswer: an unknown bucket or an unnamed "other" goes to needs review', () => {
  assert.equal(cleanAnswer({ bucket: 'close_to_booking', label: 'x', reason: ' asked for times ' }).label, '');
  assert.equal(cleanAnswer({ bucket: 'close_to_booking', label: '', reason: ' asked for times ' }).reason, 'asked for times');
  assert.equal(cleanAnswer({ bucket: 'booked' as any, label: '', reason: '' }).bucket, 'needs_review');
  assert.equal(cleanAnswer({ bucket: 'other', label: '', reason: 'odd' }).bucket, 'needs_review');
  assert.deepEqual(cleanAnswer({ bucket: 'other', label: 'Pricing question', reason: 'asks price' }), { bucket: 'other', label: 'Pricing question', reason: 'asks price' });
  assert.equal(cleanAnswer(null).bucket, 'needs_review');
});

test('summarizeReview: totals add up, fixed order, other labels, closed buckets last', () => {
  const row = (n: number, bucket: string, label = ''): ReviewRow => ({ row_id: `rec${n}`, prospect: `P${n}`, company: `C${n}`, bucket, label, reason: 'r' });
  const rows = [row(1, 'booked'), row(2, 'close_to_booking'), row(3, 'close_to_booking'), row(4, 'no_follow_up'), row(5, 'other', 'Pricing'), row(6, 'needs_info'), row(7, 'other', 'Pricing'), row(8, 'other', 'Referral')];
  const s = summarizeReview(rows, { client: 'Twenty West', total: 8, capped: false });
  assert.deepEqual(s.counts.map((c) => [c.key, c.n]), [['close_to_booking', 2], ['needs_info', 1], ['other:Pricing', 2], ['other:Referral', 1], ['no_follow_up', 1], ['booked', 1]]);
  assert.equal(s.counts.reduce((a, c) => a + c.n, 0), rows.length);
  assert.match(s.text, /\*\*Total: 8\*\*/);
  assert.match(s.line, /^Twenty West: 8 threads · Close to booking 2/);
  assert.match(summarizeReview(rows, { client: 'X', total: 1200, capped: true }).text, /the newest 8 of 1,200/);
  assert.match(summarizeReview(rows, { client: 'X', total: 8, capped: false, dryRun: true }).text, /Dry run/);
});

test('bucketKeyOf and bucketBatches', () => {
  assert.equal(bucketKeyOf('Close to booking'), 'close_to_booking');
  assert.equal(bucketKeyOf('needs information'), 'needs_info');
  assert.equal(bucketKeyOf('follow-up'), 'follow_up');
  assert.equal(bucketKeyOf('no follow up'), 'no_follow_up');
  assert.equal(bucketKeyOf('other: Pricing'), 'other:pricing');
  assert.equal(bucketKeyOf('banana'), '');
  const rows = Array.from({ length: 230 }, (_, k) => ({ row_id: `rec${k}`, last_sent: k < 30 ? 'Last Email Sent By Dulcy' : 'Last Email Sent By Prospect' }));
  const b = bucketBatches(rows);
  assert.deepEqual(b.map((x) => [x.followup, x.ids.length]), [[false, 100], [false, 100], [true, 30]]);
});

test('reviewGuard: Echo only, owner or member only, own chat only', () => {
  assert.doesNotThrow(() => reviewGuard({ role: 'member' }, 'Echo'));
  assert.doesNotThrow(() => reviewGuard({ role: 'owner' }, 'Echo'));
  assert.throws(() => reviewGuard({ role: 'owner' }, 'Atlas'), /only Echo/);
  assert.throws(() => reviewGuard({ role: 'client' as any }, 'Echo'), /owner or a team member/);
  assert.throws(() => reviewGuard({ role: 'member' }, 'Echo', { asked: true }), /own chat/);
  assert.throws(() => reviewGuard({ role: 'member' }, 'Echo', { phone: true }), /own chat/);
});

// ---------- the tools and the job (Postgres + fake Airtable) ----------
let db: Db;
let server: http.Server; let atUrl = '';
let emailRows: { id: string; fields: Record<string, unknown> }[] = [];
const writes: string[] = [];

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), airtableApiKey: 'at', airtableBaseUrl: atUrl, anthropicApiKey: undefined, dryRun: true, liveStages: [], ...over };
}
const WS = (name: string, id: number, status = 'Active') => ({ id: `recWS${String(id).padStart(12, '0')}`, fields: { Name: name, ID: id, Status: status } });
const fakeWs = (rows: ReturnType<typeof WS>[]) => ({ async list() { return rows; } }) as any;
const MEMBER = { id: 2, name: 'Josh', role: 'member' as const };
const tc = (over: Record<string, unknown> = {}) => ({ db, at: fakeWs([WS('Twenty West Media', 12), WS('Twenty West Media (Internal)', 12, 'Inactive')]), cfg: cfg(), user: MEMBER, agent: 'Echo' as const, threadId: 5, ...over });

const email = (n: number, extra: Record<string, unknown> = {}) => ({ id: `recEM${String(n).padStart(12, '0')}`, fields: {
  [EF.leadName]: `Prospect ${n}`, [EF.leadEmail]: `p${n}@acme.com`, [EF.company]: `Acme ${n}`, [EF.latestReply]: 'Sounds good, when can we talk?',
  [EF.latestReplyAt]: `2026-12-0${(n % 5) + 1}T10:00:00.000Z`, [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested', ...extra } });

before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method !== 'GET') { writes.push(`${req.method} ${req.url}`); let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => res.end(JSON.stringify({ records: [{ id: 'recNEW', fields: {} }], id: 'recNEW', fields: {} }))); return; }
    const table = new URL(req.url ?? '/', 'http://x').pathname.split('/')[3];
    res.end(JSON.stringify({ records: table === EMAILS ? emailRows : [] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  atUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { if (!skip) { await db.end(); server.close(); } });
beforeEach(async () => {
  if (skip) return;
  writes.length = 0;
  await db.query('TRUNCATE jobs, echo_reply_reviews, hq_reports, hq_chat_threads, hq_chat_messages RESTART IDENTITY CASCADE');
});

test('review_all_replies starts one job per client; a second ask while it runs is refused', { skip }, async () => {
  const r = await runReviewTool(tc(), 'review_all_replies', { client: 'Twenty West' });
  const d = r.data as any;
  assert.equal(d.client, 'Twenty West Media'); assert.equal(d.dry_run, true);
  const job = (await db.query('SELECT kind, record_id, input FROM jobs WHERE id=$1', [d.job])).rows[0];
  assert.equal(job.kind, REVIEW_JOB.kind); assert.equal(job.record_id, 'echo-review:12');
  assert.equal(job.input.wsId, 12); assert.equal(job.input.by, 'Josh');
  // A new ask in a later minute (other request id) while the first is still queued.
  await db.query(`UPDATE jobs SET request_id='old' WHERE id=$1`, [d.job]);
  await assert.rejects(runReviewTool(tc(), 'review_all_replies', { client: 'Twenty West' }), /already running/);
  await assert.rejects(runReviewTool(tc({ agent: 'Atlas' }), 'review_all_replies', { client: 'Twenty West' }), /only Echo/);
  await assert.rejects(runReviewTool(tc({ at: fakeWs([WS('Acme One', 1), WS('Acme Two', 2)]) }), 'review_all_replies', { client: 'Acme' }), /several clients/);
});

test('the review job (dry run): every thread bucketed, totals saved, report + message, nothing written to Airtable', { skip }, async () => {
  emailRows = [
    email(1), email(2), { ...email(2), id: 'recEMOLDER0000002', fields: { ...email(2).fields, [EF.latestReplyAt]: '2026-11-01T10:00:00.000Z' } },
    email(3, { [EF.stage]: 'Booked Meeting' }), email(4, { [EF.leadStatus]: 'Not Interested' }), email(5, { [EF.dnc]: true }),
  ];
  const q = await enqueue(db, { kind: REVIEW_JOB.kind, recordId: 'echo-review:12', input: { wsRec: 'recWS000000000012', wsId: 12, client: 'Twenty West Media', by: 'Josh', userId: 0, threadId: 5 }, dryRun: true });
  const out = await reviewAllStage(new JobContext(db, cfg(), q.job));
  assert.equal(out.threads, 5); assert.equal(out.total, 5); assert.equal(out.dryRun, true);
  const counts = Object.fromEntries((out.counts as any[]).map((c) => [c.key, c.n]));
  assert.deepEqual(counts, { needs_review: 2, no_follow_up: 2, booked: 1 });
  const rev = (await db.query('SELECT status, total, report_id FROM echo_reply_reviews')).rows[0];
  assert.equal(rev.status, 'done'); assert.equal(rev.total, 5); assert.ok(rev.report_id);
  const rep = (await db.query(`SELECT agent, kind FROM hq_reports WHERE id=$1`, [rev.report_id])).rows[0];
  assert.deepEqual([rep.agent, rep.kind], ['Echo', 'reply_review']);
  assert.equal(writes.filter((w) => w.includes(EMAILS)).length, 0, 'no Emails row changed');
  // The totals tool reads the finished review.
  const sum = (await runReviewTool(tc(), 'reply_review', { client: 'Twenty West' })).data as any;
  assert.equal(sum.threads, 5); assert.match(sum.totals, /Booked \/ closed won 1/);
  // Queue tool: closed buckets refused; an open bucket starts a dry-run job that writes nothing.
  await assert.rejects(runReviewTool(tc(), 'queue_bucket', { client: 'Twenty West', bucket: 'booked' }), /gets no drafts/);
  await assert.rejects(runReviewTool(tc(), 'queue_bucket', { client: 'Twenty West', bucket: 'close to booking' }), /empty/);
  const qb = (await runReviewTool(tc(), 'queue_bucket', { client: 'Twenty West', bucket: 'needs review' })).data as any;
  assert.equal(qb.threads, 2); assert.equal(qb.dry_run, true);
  const job = (await db.query('SELECT * FROM jobs WHERE id=$1', [qb.job])).rows[0];
  assert.equal(job.kind, QUEUE_BUCKET_JOB.kind);
  const qo = await queueBucketStage(new JobContext(db, cfg(), job));
  assert.deepEqual([qo.rows, qo.dryRun], [2, true]);
  assert.equal(writes.filter((w) => w.includes(EMAILS)).length, 0, 'dry run: no Emails row written');
});
