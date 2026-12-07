// Campaign review sent twice (2026-12-07): MJJ Brilliant approved the same campaign twice ~30 s apart and two
// Campaign Feedback records (and two Slack posts) were made. Alex: "it should be like a form you submit".
//   - Server: the same client + campaign + decision + notes within 10 minutes returns the first record, no new one;
//     a different decision, new notes, another campaign or another client still makes a record (never locked);
//     two sends at the same moment make one record.
//   - Web (hq/web/src/portal/reviewThanks.ts, pure, loaded as it ships): the thank-you text, one send at a time,
//     the remembered answer.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { createReviewOnce, reviewFingerprint, REVIEW_REPEAT_MINUTES } from '../src/hq/portalWrites.js';
import { CFB, T } from '../src/hq/portalFields.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const web: any = await import(new URL('../../../hq/web/src/portal/reviewThanks.ts', import.meta.url).href);

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const MJJ = rec('Mjj'), OTHER = rec('Other'), C1 = rec('CampA'), C2 = rec('CampB');
let created: { table: string; fields: Record<string, unknown> }[] = [];
let n = 0;
const at = {
  async create(table: string, fields: Record<string, unknown>) {
    await new Promise((r) => setTimeout(r, 20)); // a slow Airtable call: two sends overlap
    created.push({ table, fields }); return rec(`Fb${++n}`);
  },
};
const approve = (c: string, extra: Record<string, unknown> = {}) => ({ [CFB.lead]: c, [CFB.campaigns]: [c], [CFB.feedback]: 'Approve Campaign', ...extra });
const changes = (c: string, notes: string) => ({ [CFB.lead]: c, [CFB.campaigns]: [c], [CFB.feedback]: 'Request Changes', [CFB.changes]: 'Copy', [CFB.reviewCopy]: notes });

before(async () => {
  if (!url) return;
  db = createPool(url);
  await migrate(db);
});
after(async () => { if (db) await db.end(); });
beforeEach(async () => { created = []; if (db) await db.query('TRUNCATE hq_portal_reviews'); });

test('the same approval twice ~30 s apart makes one Campaign Feedback record', { skip }, async () => {
  const a = await createReviewOnce(db, at, MJJ, C1, approve(C1));
  const b = await createReviewOnce(db, at, MJJ, C1, approve(C1));
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.id, a.id, 'the second send gets the first record back');
  assert.equal(created.length, 1);
  assert.equal(created[0].table, T.campaignFeedback);
  const rows = await db.query('SELECT client_rec, campaign_rec, decision, record_id FROM hq_portal_reviews');
  assert.deepEqual(rows.rows, [{ client_rec: MJJ, campaign_rec: C1, decision: 'Approve Campaign', record_id: a.id }]);
});

test('two sends at the same moment (double tap) make one record', { skip }, async () => {
  const [a, b] = await Promise.all([createReviewOnce(db, at, MJJ, C1, approve(C1)), createReviewOnce(db, at, MJJ, C1, approve(C1))]);
  assert.equal(created.length, 1);
  assert.equal(a.id, b.id);
  assert.deepEqual([a.duplicate, b.duplicate].sort(), [false, true]);
});

test('not locked: a different decision, new notes, another campaign or another client is a new record', { skip }, async () => {
  await createReviewOnce(db, at, MJJ, C1, approve(C1));
  assert.equal((await createReviewOnce(db, at, MJJ, C1, changes(C1, 'Shorter email 2'))).duplicate, false, 'different decision');
  assert.equal((await createReviewOnce(db, at, MJJ, C1, changes(C1, 'Shorter email 2'))).duplicate, true, 'same change request again');
  assert.equal((await createReviewOnce(db, at, MJJ, C1, changes(C1, 'Also fix the subject line'))).duplicate, false, 'new notes');
  assert.equal((await createReviewOnce(db, at, MJJ, C2, approve(C2))).duplicate, false, 'another campaign');
  assert.equal((await createReviewOnce(db, at, OTHER, C1, approve(C1))).duplicate, false, 'another client');
  assert.equal(created.length, 5);
});

test(`after ${REVIEW_REPEAT_MINUTES} minutes the same answer is a new record again`, { skip }, async () => {
  await createReviewOnce(db, at, MJJ, C1, approve(C1));
  await db.query(`UPDATE hq_portal_reviews SET created_at = now() - interval '11 minutes'`);
  assert.equal((await createReviewOnce(db, at, MJJ, C1, approve(C1))).duplicate, false);
  assert.equal(created.length, 2);
});

test('a failed Airtable create leaves nothing behind, so the retry writes', { skip }, async () => {
  const broken = { async create(): Promise<string> { throw new Error('Airtable 503'); } };
  await assert.rejects(createReviewOnce(db, broken, MJJ, C1, approve(C1)), /503/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hq_portal_reviews')).rows[0].n, 0);
  assert.equal((await createReviewOnce(db, at, MJJ, C1, approve(C1))).duplicate, false);
});

test('fingerprint: same fields in any order match; the notes change it', () => {
  const a = { [CFB.feedback]: 'Approve Campaign', [CFB.lead]: C1 };
  const b = { [CFB.lead]: C1, [CFB.feedback]: 'Approve Campaign' };
  assert.equal(reviewFingerprint(a), reviewFingerprint(b));
  assert.notEqual(reviewFingerprint(a), reviewFingerprint({ ...a, [CFB.context]: 'Thanks' }));
  assert.match(reviewFingerprint(a), /^[0-9a-f]{64}$/);
});

test('web: the thank-you replaces the form, in the old Softr form-message style', () => {
  assert.deepEqual(web.reviewThanks('Approve Campaign'), { title: 'Thanks for approving.', sub: "We'll launch your campaign and let you know when it's live." });
  const rc = web.reviewThanks('Request Changes');
  assert.equal(rc.title, 'Thanks for your feedback.');
  assert.equal(rc.sub, "Hi there, we'll make the requested changes and submit a new version within 48 hours for you to review. Our team will implement your feedback, revise the campaign, and you'll receive another review notification in Slack. Thank you!");
  assert.equal(web.EDIT_TURNAROUND, 'within 48 hours');
  assert.match(web.reviewThanks('Request Changes', 'Chris Awad').sub, /^Hi Chris, we'll make/);
});

test('web: one send at a time', () => {
  const g = web.submitGate();
  assert.equal(g.start(), true);
  assert.equal(g.start(), false, 'second tap while sending');
  assert.equal(g.busy, true);
  g.end();
  assert.equal(g.start(), true, 'after it finished (e.g. an error) it can be sent again');
});

test('web: the remembered answer lasts 10 minutes', () => {
  const now = Date.parse('2026-12-07T16:00:00Z');
  const raw = (ms: number) => JSON.stringify({ decision: 'Approve Campaign', at: now - ms });
  assert.equal(web.recentAnswer(raw(30_000), now), 'Approve Campaign');
  assert.equal(web.recentAnswer(raw(10 * 60_000), now), '');
  assert.equal(web.recentAnswer(null, now), '');
  assert.equal(web.recentAnswer('not json', now), '');
  assert.equal(web.recentAnswer(JSON.stringify({ decision: 1, at: now }), now), '');
  assert.equal(web.answerKey('AbC'), 'portal.review.AbC');
});
