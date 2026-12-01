// Inbox → Stats, real numbers (Alex's live test 2026-11-30: "Meetings booked 0" while the same page said 20 meetings,
// touches UNKNOWN, median 5.5 days, 0% in 15 min). Realistic fixtures shaped like the live Emails rows (Meeting Booked
// At empty on every row, Date of Call Booked on some, WON + booked stage on all), EmailBison threads, and the rule that
// the top number equals the breakdown. Plus the Postgres copy, the thread backfill and the precomputed snapshot.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { _resetStatsCache, bookedAtOf, computeStats, emailsPerOf, meetingsIn, periodDays, syncStatsConvs, toConv, type StatsConv, type StatsSource } from '../src/hq/inboxStats.js';
import { needsRead, threadSig, threadTimes, type StoredThread } from '../src/hq/replyThreads.js';
import { _resetStatsWarm, readSnapshot, scopesOf, snapKey, warmStats, type ActiveClient } from '../src/hq/statsWarm.js';
import { _resetInboxCache } from '../src/hq/inbox.js';
import { EF, RA, BK } from '../src/agents/emailsFields.js';
import { XF } from '../src/hq/inbox.js';
import { bookedDayOf } from '../src/hq/clientProfit.js';

const NOW = Date.parse('2026-11-30T17:00:00Z'); // 12:00 PM New York
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const H = 60, D = 1440;
const names = { rec: new Map<string, string>(), bison: new Map([['2', 'Dulcy'], ['42', 'Twenty West Media (Internal)'], ['66', 'GLOBALMEDIAGROUP LTD'], ['68', 'Snowball Print Marketing'], ['9', 'Lead Flo Marketing']]) };

/** An Emails row as the live table has it (field ids): Meeting Booked At is never set. */
function row(o: { ws: string; latest: string; won?: boolean; call?: string; status?: string; intent?: string; lastBy?: 'us' | 'them'; replyId?: string }) {
  return {
    [EF.workspace]: o.ws, [EF.latestReplyAt]: o.latest, [EF.leadStatus]: o.status ?? 'Interested', [RA.intent]: o.intent ?? '',
    [EF.lastSent]: o.lastBy === 'them' ? 'Last Email Sent By Prospect' : 'Last Email Sent By Dulcy', [EF.replyId]: o.replyId ?? '100',
    ...(o.won ? { [BK.opportunity]: 'WON', [EF.stage]: 'Booked Meeting' } : {}), ...(o.call ? { [BK.callDate]: o.call } : {}),
  };
}

test('booked: Date of Call Booked, else the last reply on a WON row (Meeting Booked At is empty live)', () => {
  assert.equal(bookedAtOf(row({ ws: '2', latest: ago(5 * D), won: true, call: '2026-11-18' })), '2026-11-18');
  assert.equal(bookedAtOf(row({ ws: '66', latest: '2026-11-23T20:51:20.000Z', won: true })), '2026-11-23T20:51:20.000Z');
  assert.equal(bookedAtOf(row({ ws: '66', latest: ago(D) })), '', 'not WON: not a meeting');
  assert.equal(bookedAtOf({ [XF.meetingBookedAt]: '2026-11-20T10:00:00Z', [BK.callDate]: '2026-11-25' }), '2026-11-20T10:00:00Z', 'Meeting Booked At first when set');
  assert.equal(bookedDayOf('2026-12-01T02:00:00Z'), '2026-11-30', 'a 9 pm ET booking counts on its New York day');
  const c = toConv('recX', row({ ws: '42', latest: ago(D), won: true, call: '2026-11-23' }), names);
  assert.equal(c.bookedAt, '2026-11-23');
  assert.equal(c.ws, '42');
  assert.equal(c.clientKey, 'twentywestmedia');
});

test('threadTimes: the prospect vs us, from EmailBison folders and addresses', () => {
  const t = threadTimes({
    current_reply: { id: 5, folder: 'Inbox', from_email_address: 'Dana@Acme.com', date_received: '2026-11-29T15:20:00Z' },
    older_messages: [
      { id: 3, folder: 'Inbox', from_email_address: 'dana@acme.com', date_received: '2026-11-29T14:00:00Z' },
      { id: 4, folder: 'Sent', type: 'Outgoing Email', from_email_address: 'alex@dulcy.io', date_received: '2026-11-29T14:09:00Z' },
      { id: 2, folder: 'Inbox', from_email_address: 'ceo@acme.com', date_received: '2026-11-29T14:30:00Z' },
    ],
    newer_messages: [{ id: 6, folder: 'Sent', from_email_address: 'alex@dulcy.io', date_received: '2026-11-29T15:21:30Z' }, { id: 7, folder: 'Inbox', from_email_address: 'dana@acme.com', date_received: 'not a date' }],
  });
  assert.deepEqual(t.prospect, ['2026-11-29T14:00:00.000Z', '2026-11-29T14:30:00.000Z', '2026-11-29T15:20:00.000Z']);
  assert.deepEqual(t.ours, ['2026-11-29T14:09:00.000Z', '2026-11-29T15:21:30.000Z']);
});

test('needsRead: new and changed rows first, newest first, a failed read waits', () => {
  const now = NOW;
  const cands = [
    { record: 'recA', workspace: '2', replyId: '10', sig: 's1', at: ago(10) },
    { record: 'recB', workspace: '2', replyId: '11', sig: 's2', at: ago(20) },
    { record: 'recC', workspace: '2', replyId: '12', sig: 's3', at: ago(30) },
    { record: 'recD', workspace: '', replyId: '13', sig: 's4', at: ago(5) },
    { record: 'recE', workspace: '2', replyId: '14', sig: 's5', at: ago(40) },
  ];
  const have = new Map<string, StoredThread>([
    ['recB', { sig: 's2', prospect: [], ours: [], error: '', fetchedAt: ago(60) }], // unchanged: skip
    ['recC', { sig: 'old', prospect: [], ours: [], error: '', fetchedAt: ago(60) }], // changed: read again
    ['recE', { sig: 's5', prospect: [], ours: [], error: 'HTTP 500', fetchedAt: ago(60) }], // failed 1 h ago: wait
  ]);
  assert.deepEqual(needsRead(cands, have, now, 10).map((c) => c.record), ['recA', 'recC']);
  assert.deepEqual(needsRead(cands, have, now + 7 * 3_600_000, 10).map((c) => c.record), ['recA', 'recC', 'recE']);
  assert.deepEqual(needsRead(cands, have, now, 1).map((c) => c.record), ['recA']);
});

// A realistic month: 4 active clients (Dulcy, Twenty West, GMG, Snowball) and Lead Flo (inactive since 11-25).
const active: ActiveClient[] = [
  { key: 'dulcy', name: 'Dulcy', ws: ['2'] }, { key: 'twentywestmedia', name: 'Twenty West Media', ws: ['42'] },
  { key: 'globalmediagroupltd', name: 'GLOBALMEDIAGROUP LTD', ws: ['66'] }, { key: 'snowballprintmarketing', name: 'Snowball Print Marketing', ws: ['68'] },
];
function month(): StatsSource {
  const rows: [string, Record<string, unknown>][] = [
    // Booked meetings, shaped like the live rows on 2026-11-30.
    ['recM01', row({ ws: '66', latest: '2026-11-23T20:51:20Z', won: true })],
    ['recM02', row({ ws: '66', latest: '2026-11-24T16:04:02Z', won: true })],
    ['recM03', row({ ws: '2', latest: '2026-11-13T18:36:31Z', won: true, call: '2026-11-18' })],
    ['recM04', row({ ws: '2', latest: '2026-11-18T21:11:41Z', won: true })],
    ['recM05', row({ ws: '42', latest: '2026-11-18T20:07:57Z', won: true, call: '2026-11-23' })],
    ['recM06', row({ ws: '42', latest: '2026-11-17T10:50:12Z', won: true, call: '2026-12-03' })], // a call next week: counts on 12/3
    ['recM07', row({ ws: '68', latest: '2026-11-12T20:34:40Z', won: true, call: '2026-11-16' })],
    ['recM08', row({ ws: '66', latest: '2026-10-26T09:52:27Z', won: true })], // older than 30 days
    ['recM09', row({ ws: '9', latest: '2026-11-20T15:00:00Z', won: true })], // Lead Flo: inactive client
    ['recM10', row({ ws: '2', latest: '2026-11-30T16:30:00Z', won: true })], // booked today
    // Conversations that need an answer, with EmailBison threads.
    ['recR01', row({ ws: '2', latest: ago(3 * H), replyId: '201' })],
    ['recR02', row({ ws: '42', latest: ago(2 * D), replyId: '202' })],
    ['recR03', row({ ws: '66', latest: ago(50), lastBy: 'them', replyId: '203' })],
    ['recR04', row({ ws: '68', latest: ago(5 * D), replyId: '204' })], // answered in EmailBison by hand, no thread read yet
    ['recN01', row({ ws: '2', latest: ago(D), status: 'Not Interested', intent: 'Not Interested' })],
  ];
  const convs: StatsConv[] = rows.map(([id, f]) => toConv(id, f, names));
  const threads = new Map([
    ['recM01', { prospect: ['2026-11-23T19:00:00.000Z'], ours: ['2026-11-23T19:04:00.000Z', '2026-11-23T20:30:00.000Z'] }],
    ['recM03', { prospect: ['2026-11-13T15:00:00.000Z'], ours: ['2026-11-13T15:12:00.000Z', '2026-11-13T18:00:00.000Z', '2026-11-14T13:00:00.000Z'] }],
    ['recR01', { prospect: [ago(3 * H)], ours: [ago(3 * H - 7)] }], // 7 min, typed in EmailBison
    ['recR02', { prospect: [ago(2 * D)], ours: [ago(2 * D - 45)] }], // 45 min
    ['recR03', { prospect: [ago(50)], ours: [] }], // still waiting
  ]);
  return { convs, replyTimes: new Map(), sends: [{ record: 'recR02', at: ago(2 * D - 44), who: 'approved', by: 'Josh' }], sendLogFrom: ago(4 * D), threads, readAt: ago(1), truncated: false };
}

test('the top number equals the breakdown: all clients and each client, 7 / 30 / 90 days', () => {
  const src = month();
  const scopes = scopesOf(active);
  for (const period of [7, 30, 90] as const) {
    const { fromDay, toDay } = periodDays(period, NOW);
    const per = new Map(active.map((c) => [c.key, meetingsIn(src.convs, fromDay, toDay, scopes.get(c.key)).length]));
    const results = (sent: number) => ({ window: 'custom' as const, sent, replies: 0, interested: 10, meetings: 999, contacted: null, emailsPerMeeting: null, emailsPerPositive: null, interestedToBooked: null, stale: false });
    const r = { from: fromDay, to: toDay, readAt: ago(1), errors: [], rows: active.map((c) => ({ id: c.key, key: c.key, name: c.name, results: results(1000), note: '' })) };
    for (const [client, scope] of scopes) {
      const top = computeStats(src, [], period, client, NOW, scope);
      const bottom = emailsPerOf(r, period, client, per);
      assert.equal(top.meetings.booked, bottom.meetings, `${period} days, ${client || 'all'}: top ${top.meetings.booked} vs breakdown ${bottom.meetings}`);
    }
  }
  const all30 = computeStats(src, [], 30, '', NOW, scopes.get(''));
  // M01 M02 M03 M04 M05 M07 M10 = 7 (M06 is on 12/3, M08 is older, M09 is Lead Flo, inactive).
  assert.equal(all30.meetings.booked, 7);
  assert.deepEqual([all30.meetings.fromDay, all30.meetings.toDay], ['2026-11-01', '2026-11-30']);
  // 11/24 to 11/30: M02 (11/24) and M10 (today); M01 was 11/23 (New York), M05's call 11/23.
  assert.equal(computeStats(src, [], 7, '', NOW, scopes.get('')).meetings.booked, 2);
});

test('touches per meeting and speed come from the EmailBison threads (not only the HQ send log)', () => {
  const src = month();
  const scopes = scopesOf(active);
  const s = computeStats(src, [], 30, '', NOW, scopes.get(''));
  // Touches: M01 2 (before 20:51 + 1 h), M03 3 (before the end of the call day 11/18), every other meeting 0 (no thread, no send).
  assert.equal(s.meetings.touches, 5);
  assert.equal(s.meetings.touchesPerMeeting, Math.round((5 / 7) * 10) / 10);
  // Speed (30 days): M01 4 min, M03 12 min, R01 7 min, R02 45 min answered; R03 waiting; R04 answered by hand, not read.
  assert.equal(s.speed.answered, 4);
  assert.equal(s.speed.waiting, 1);
  // Answered with no thread read yet (we wrote last): M02, M04, M05, M06, M07, M09, M10 and R04.
  assert.equal(s.speed.byHand, 8);
  assert.equal(s.speed.within15, 3);
  assert.equal(s.speed.pct15, 60);
  assert.equal(s.speed.medianMin, 9.5);
  assert.equal(s.speed.fromBison, 4);
  // Sent in EmailBison: R01's reply (no engine send) and M01/M03 in the period; R02's matches Josh's HQ send.
  assert.equal(s.sent.total, 1);
  assert.ok(s.sent.inBison >= 3);
  assert.ok(s.unknown.some((u) => /not read from EmailBison yet/.test(u)));
});

test('one client: only its workspaces', () => {
  const src = month();
  const scopes = scopesOf(active);
  const gmg = computeStats(src, [], 30, 'globalmediagroupltd', NOW, scopes.get('globalmediagroupltd'));
  assert.equal(gmg.meetings.booked, 2);
  assert.equal(gmg.received.conversations, 3, 'M01, M02, R03');
});

// ---------- the database: the copy, the threads, the snapshot ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  _resetStatsCache(); _resetInboxCache(); _resetStatsWarm();
  if (skip) return;
  await db.query(`DELETE FROM hq_stats_convs`); await db.query(`DELETE FROM hq_stats_state`); await db.query(`DELETE FROM hq_reply_threads`); await db.query(`DELETE FROM hq_stats_snapshots`);
});

function fakeAt(rows: { id: string; fields: Record<string, unknown> }[], lists: string[]) {
  return {
    async list(table: string, formula: string) {
      lists.push(`${table} ${formula}`);
      if (table !== 'tblADFhWhTcLrl1UY') return [];
      return formula.includes('LAST_MODIFIED_TIME') ? rows.filter((r) => r.fields.__changed) : rows;
    },
    async get() { return null; }, async create() { return { id: 'recNEW' } as any; }, async update() { return {} as any; },
  };
}

test('syncStatsConvs: the whole window once, then only changed rows; rows that left the window go', { skip }, async () => {
  const lists: string[] = [];
  const rows = [{ id: 'recS1', fields: row({ ws: '2', latest: ago(D), won: true }) }, { id: 'recS2', fields: row({ ws: '66', latest: ago(2 * D) }) }];
  const at = fakeAt(rows, lists);
  const a = await syncStatsConvs(at as any, db, NOW);
  assert.equal(a.mode, 'full'); assert.equal(a.rows, 2);
  assert.ok(lists[0].includes('Date of Call Booked'), 'the window includes call dates');
  (rows[0].fields as any).__changed = true;
  const b = await syncStatsConvs(at as any, db, NOW + 60_000);
  assert.equal(b.mode, 'changed'); assert.equal(b.rows, 1);
  assert.ok(lists[1].includes('LAST_MODIFIED_TIME'));
  rows.pop();
  const c = await syncStatsConvs(at as any, db, NOW + 7 * 3_600_000);
  assert.equal(c.mode, 'full');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_stats_convs`)).rows[0].n, 1);
});

test('warmStats: reads threads (bounded), writes every snapshot; the snapshot is what the page gets', { skip }, async () => {
  const lists: string[] = [];
  const rows = [
    { id: 'recW1', fields: row({ ws: '2', latest: ago(3 * H), replyId: '301' }) },
    { id: 'recW2', fields: row({ ws: '2', latest: ago(D), won: true, replyId: '302' }) },
    { id: 'recW3', fields: row({ ws: '66', latest: ago(2 * D), replyId: '303' }) },
  ];
  const calls: number[] = [];
  const thread = async (_ws: number, replyId: number) => {
    calls.push(replyId);
    if (replyId === 303) throw new Error('HTTP 500');
    const t = Date.parse(replyId === 301 ? ago(3 * H) : ago(D + 30));
    return { current_reply: { folder: 'Inbox', from_email_address: 'p@x.com', date_received: new Date(t).toISOString() }, newer_messages: [{ folder: 'Sent', from_email_address: 'us@dulcy.io', date_received: new Date(t + 6 * 60_000).toISOString() }] };
  };
  const stats = async () => ({ sent: 3000, contacted: 0, replies: 0, interested: 6, bounced: 0 });
  const r = await warmStats({ db, at: fakeAt(rows, lists) as any, thread, bisonStats: stats, active: async () => [{ key: 'dulcy', name: 'Dulcy', ws: ['2'] }], now: () => NOW, threadsPerRun: 10 }, { emails: true });
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(calls.sort(), [301, 302, 303]);
  assert.deepEqual(r.threads, { read: 2, failed: 1, left: 0 });
  const s = await readSnapshot<any>(db, snapKey('stats', 30, ''));
  assert.ok(s, 'all clients, 30 days');
  assert.equal(s.speed.answered, 2, 'W1 and W2: 6 min each, from EmailBison');
  assert.equal(s.speed.within15, 2);
  assert.equal(s.meetings.booked, 1);
  assert.equal(s.meetings.touches, 1);
  const d = await readSnapshot<any>(db, snapKey('stats', 7, 'dulcy'));
  assert.equal(d.meetings.booked, 1);
  const e = await readSnapshot<any>(db, snapKey('emails', 30, ''));
  assert.equal(e.meetings, s.meetings.booked, 'the breakdown says the same number');
  assert.equal(e.perMeeting, 3000);
  // A second run reads no thread again (nothing changed; the failed one waits).
  calls.length = 0;
  await warmStats({ db, at: fakeAt(rows, lists) as any, thread, bisonStats: stats, active: async () => [{ key: 'dulcy', name: 'Dulcy', ws: ['2'] }], now: () => NOW + 60_000 });
  assert.deepEqual(calls, []);
  assert.equal(threadSig({ replyId: '301', at: ago(3 * H), lastSentByUs: true }), `301|${ago(3 * H)}|us`);
});
