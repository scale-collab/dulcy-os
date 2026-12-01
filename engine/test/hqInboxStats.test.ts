// Inbox → Stats (Alex 2026-11-30): the numbers' math (received, positive, who sent, awaiting first reply, speed,
// meetings and touches, emails per interested / per meeting) and the database read that classifies sends. Fake data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { _resetStatsCache, computeStats, emailsPerOf, sendWho, statsSource, toConv, type StatsConv, type StatsSource } from '../src/hq/inboxStats.js';
import { _resetInboxCache } from '../src/hq/inbox.js';
import { EF, RA } from '../src/agents/emailsFields.js';

const NOW = Date.parse('2026-11-30T17:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const conv = (id: string, o: Partial<StatsConv> = {}): StatsConv => ({ id, clientKey: 'acme', client: 'Acme', at: ago(600), positive: true, needsAnswer: true, lastSentByUs: true, handedToClient: false, bookedAt: '', bookedNoDate: false, ...o });

function source(): StatsSource {
  return {
    convs: [
      // A: replied 10 h ago, Echo auto-answered 5 min later, then booked.
      conv('recAAAAAAAAAAAAAA', { at: ago(600), bookedAt: ago(60) }),
      // B: two prospect messages (first 2 days ago), Alex approved Echo's draft 40 min after the first; one follow-up later.
      conv('recBBBBBBBBBBBBBB', { at: ago(300) }),
      // C: not interested: counts as a reply, not positive, not in the speed numbers.
      conv('recCCCCCCCCCCCCCC', { at: ago(200), positive: false, needsAnswer: false, lastSentByUs: false }),
      // D: interested, still waiting (prospect wrote last), no send.
      conv('recDDDDDDDDDDDDDD', { at: ago(90), lastSentByUs: false }),
      // E: answered by hand in EmailBison (we wrote last, no engine send).
      conv('recEEEEEEEEEEEEEE', { at: ago(500) }),
      // F: another client, old (outside 7 days), booked 20 days ago.
      conv('recFFFFFFFFFFFFFF', { clientKey: 'beta', client: 'Beta', at: ago(30 * 1440), bookedAt: ago(20 * 1440) }),
    ],
    replyTimes: new Map([['recBBBBBBBBBBBBBB', [ago(2 * 1440)]]]),
    sends: [
      { record: 'recAAAAAAAAAAAAAA', at: ago(595), who: 'auto', by: 'Echo (auto-send)' },
      { record: 'recBBBBBBBBBBBBBB', at: ago(2 * 1440 - 40), who: 'approved', by: 'Alex' },
      { record: 'recBBBBBBBBBBBBBB', at: ago(280), who: 'person', by: 'Josh' },
      { record: 'recFFFFFFFFFFFFFF', at: ago(25 * 1440), who: 'approved', by: 'Slack' },
      { record: 'recFFFFFFFFFFFFFF', at: ago(22 * 1440), who: 'auto', by: 'Echo (auto-send)' },
    ],
    sendLogFrom: ago(60 * 1440), readAt: ago(1), truncated: false,
  };
}
const waiting = [
  { id: 'recDDDDDDDDDDDDDD', clientKey: 'acme', client: 'Acme', prospect: 'Dana', at: ago(90), tab: 'nodraft' as const, kind: 'reply' as const },
  { id: 'recBBBBBBBBBBBBBB', clientKey: 'acme', client: 'Acme', prospect: 'Bo', at: ago(10), tab: 'approve' as const, kind: 'reply' as const },
  { id: 'recZZZZZZZZZZZZZZ', clientKey: 'acme', client: 'Acme', prospect: 'Zed', at: ago(30), tab: 'approve' as const, kind: 'followup' as const },
];

test('stats: replies, positive, who sent, by hand (7 days, all clients)', () => {
  const s = computeStats(source(), waiting, 7, '', NOW);
  // Messages: A, B (2: Echo's log + newest), C, D, E = 6 in 5 conversations; F is older than 7 days.
  assert.deepEqual(s.received, { messages: 6, conversations: 5 });
  assert.equal(s.positive.conversations, 4);
  assert.equal(s.positive.pctOfConversations, 80);
  assert.equal(s.sent.total, 3);
  assert.deepEqual([s.sent.auto, s.sent.approved, s.sent.person], [1, 1, 1]);
  assert.deepEqual(s.sent.byWho.map((w) => `${w.who}:${w.by}:${w.count}`).sort(), ['approved:Alex:1', 'auto:Echo (auto-send):1', 'person:Josh:1']);
  assert.equal(s.sent.byHand, 1, 'E was answered outside HQ');
  assert.ok(s.unknown.some((u) => /answered in EmailBison and not read yet/.test(u)));
});

test('stats: speed to our first reply, 15 min and 1 hour', () => {
  const s = computeStats(source(), waiting, 7, '', NOW);
  // A: 5 min. B: 40 min from its FIRST message. D: still waiting. E: by hand (UNKNOWN, left out). C: not an answer type.
  assert.equal(s.speed.answered, 2);
  assert.equal(s.speed.waiting, 1);
  assert.equal(s.speed.byHand, 1);
  assert.equal(s.speed.measured, 3);
  assert.equal(s.speed.medianMin, 22.5);
  assert.equal(s.speed.avgMin, 22.5);
  assert.equal(s.speed.within15, 1);
  assert.equal(s.speed.within60, 2);
  assert.equal(s.speed.pct15, 33.3);
  assert.equal(s.speed.pct60, 66.7);
});

test('stats: awaiting first reply now, with the oldest wait', () => {
  const s = computeStats(source(), waiting, 7, '', NOW);
  // D never had a send: first. B had sends: next. Z is a follow-up draft: not a reply we owe.
  assert.equal(s.awaiting.first, 1);
  assert.equal(s.awaiting.next, 1);
  assert.equal(s.awaiting.oldestProspect, 'Dana');
  assert.equal(s.awaiting.oldestFirstMin, 90);
});

test('stats: meetings and touches per meeting; client filter; 30 days', () => {
  const week = computeStats(source(), waiting, 7, '', NOW);
  assert.equal(week.meetings.booked, 1);
  assert.equal(week.meetings.touches, 1);
  assert.equal(week.meetings.touchesPerMeeting, 1);
  const month = computeStats(source(), waiting, 30, '', NOW);
  assert.equal(month.meetings.booked, 2);
  assert.equal(month.meetings.touches, 3, 'A: 1, F: 2 sends before its booking');
  assert.equal(month.meetings.touchesPerMeeting, 1.5);
  const beta = computeStats(source(), waiting, 30, 'beta', NOW);
  assert.equal(beta.received.conversations, 1);
  assert.equal(beta.sent.total, 2);
  assert.equal(beta.awaiting.first, 0);
  assert.equal(beta.meetings.booked, 1);
  assert.deepEqual(beta.clients.map((c) => c.key), ['acme', 'beta']);
});

test('stats: UNKNOWN instead of a guess', () => {
  const src = { ...source(), sends: [], sendLogFrom: '' };
  const s = computeStats(src, [], 7, '', NOW);
  assert.equal(s.speed.medianMin, null);
  assert.equal(s.speed.avgMin, null);
  assert.ok(s.unknown.some((u) => /No reply sent by the engine yet/.test(u)));
  const late = computeStats({ ...source(), sendLogFrom: ago(3 * 1440) }, [], 7, '', NOW);
  assert.ok(late.unknown.some((u) => /send log starts/.test(u)));
  const none = computeStats({ ...source(), convs: [] }, [], 7, '', NOW);
  assert.equal(none.meetings.touchesPerMeeting, null);
  assert.equal(none.positive.pctOfConversations, null);
});

test('sendWho: auto-send, an HQ press, Slack and Airtable buttons', () => {
  assert.deepEqual(sendWho({ via: 'auto-send, client settings', requestId: 'send:rec:Approve Draft:x:y' }), { who: 'auto', by: 'Echo (auto-send)' });
  assert.deepEqual(sendWho({ via: 'Airtable', requestId: 'send:rec:Approve Draft:x:y' }, { kind: 'sent', by: 'Josh', role: 'member' }), { who: 'approved', by: 'Josh' });
  assert.deepEqual(sendWho({ via: 'Airtable', requestId: 'send:rec:Send Edited Reply:x:y' }, { kind: 'edit_sent', by: 'Alex', role: 'owner' }), { who: 'person', by: 'Alex' });
  assert.deepEqual(sendWho({ via: 'Slack', requestId: 'send:rec:Approve Draft:x:y' }), { who: 'approved', by: 'Slack' });
  assert.deepEqual(sendWho({ via: 'Airtable', requestId: 'send:rec:Send Edited Reply:x:y' }), { who: 'person', by: 'outside HQ' });
});

test('toConv: positive, needs an answer, booked without a date', () => {
  const names = { rec: new Map([['recWS000000000001', 'Acme Co']]), bison: new Map<string, string>() };
  const c = toConv('rec1', { [RA.clients]: ['recWS000000000001'], [RA.intent]: 'Cost Objection', [EF.leadStatus]: 'Interested', [EF.stage]: 'Booked Meeting', [EF.lastSent]: 'Last Email Sent By Dulcy' }, names);
  assert.equal(c.clientKey, 'acmeco');
  assert.equal(c.needsAnswer, true);
  assert.equal(c.bookedNoDate, true);
  assert.equal(c.lastSentByUs, true);
  assert.equal(toConv('rec2', { [RA.intent]: 'Not Interested', [EF.leadStatus]: 'Interested' }, names).positive, false);
  assert.equal(toConv('rec3', { [EF.leadStatus]: 'Meeting Request' }, names).positive, true);
});

test('emails per interested lead / per meeting booked', () => {
  const res = (sent: number, interested: number, meetings: number) => ({ window: 'custom' as const, sent, replies: 0, interested, meetings, contacted: null, emailsPerMeeting: null, emailsPerPositive: null, interestedToBooked: null, stale: false });
  const r = { from: '2026-11-01', to: '2026-11-30', readAt: ago(1), errors: [], rows: [
    { id: 'a', key: 'acme', name: 'Acme', results: res(6000, 10, 3), note: '' },
    { id: 'b', key: 'beta', name: 'Beta', results: res(4000, 10, 2), note: '' },
    { id: 'c', key: 'gamma', name: 'Gamma', results: null, note: 'No EmailBison workspace on record' },
  ] };
  const all = emailsPerOf(r, 30, '');
  assert.deepEqual([all.sent, all.interested, all.meetings, all.perInterested, all.perMeeting, all.clients], [10000, 20, 5, 500, 2000, 2]);
  assert.ok(all.unknown.some((u) => /Gamma/.test(u)));
  const one = emailsPerOf(r, 30, 'acme');
  assert.deepEqual([one.perInterested, one.perMeeting], [600, 2000]);
  const none = emailsPerOf(r, 30, 'nobody');
  assert.equal(none.perInterested, null);
  assert.ok(none.unknown.some((u) => /UNKNOWN/.test(u)));
});

// ---------- the database read (TEST_DATABASE_URL) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  _resetStatsCache(); _resetInboxCache();
  if (skip) return;
  await db.query(`DELETE FROM jobs WHERE kind='reply.send' AND record_id LIKE 'recSTAT%'`);
  await db.query(`DELETE FROM hq_draft_events WHERE email_record LIKE 'recSTAT%'`);
  await db.query(`DELETE FROM sean_drafts WHERE email_record LIKE 'recSTAT%'`);
});

test('statsSource: real sends only, classified by the HQ press', { skip }, async () => {
  const sent = new Date(Date.now() - 3_600_000);
  const job = (rec: string, via: string, action: string, status = 'succeeded', dry = false, result: object = { sentReplyId: 7 }) => db.query(
    `INSERT INTO jobs (kind, record_id, input, status, dry_run, result, request_id, created_at, updated_at) VALUES ('reply.send',$1,$2,$3,$4,$5,$6,$7,$7)`,
    [rec, JSON.stringify({ emailsRecordId: rec, via }), status, dry, JSON.stringify(result), `send:${rec}:${action}:${Math.random()}`, sent]);
  await job('recSTAT0000000001', 'auto-send, client settings', 'Approve Draft');
  await job('recSTAT0000000002', 'Airtable', 'Approve Draft');
  await db.query(`INSERT INTO hq_draft_events (email_record, kind, by_name, by_role, created_at) VALUES ('recSTAT0000000002','sent','Josh','member',$1)`, [new Date(sent.getTime() - 60_000)]);
  await job('recSTAT0000000003', 'Slack', 'Send Edited Reply');
  await job('recSTAT0000000004', 'Airtable', 'Approve Draft', 'failed');
  await job('recSTAT0000000005', 'Airtable', 'Approve Draft', 'succeeded', true, { dryRun: true });
  await db.query(`INSERT INTO sean_drafts (email_record, reply_at, action) VALUES ('recSTAT0000000002',$1,'reply')`, [new Date(sent.getTime() - 2 * 3_600_000).toISOString()]);
  const lists: string[] = [];
  const at = { async list(table: string, formula: string) { lists.push(`${table} ${formula}`); return table === 'tblADFhWhTcLrl1UY' ? [{ id: 'recSTAT0000000002', fields: { [EF.latestReplyAt]: sent.toISOString(), [RA.intent]: 'Interested' } }] : []; } };
  const src = await statsSource(at as any, db);
  const mine = src.sends.filter((s) => s.record.startsWith('recSTAT')).sort((a, b) => a.record.localeCompare(b.record));
  assert.deepEqual(mine.map((s) => `${s.record.slice(-1)}:${s.who}:${s.by}`), ['1:auto:Echo (auto-send)', '2:approved:Josh', '3:person:Slack']);
  assert.equal(src.replyTimes.get('recSTAT0000000002')?.length, 1);
  assert.equal(src.convs.length, 1);
  assert.ok(lists.some((l) => l.includes('Meeting Booked At')), 'the read includes meetings booked in the window');
  // Cached: a second call reads nothing new.
  const n = lists.length;
  await statsSource(at as any, db);
  assert.equal(lists.length, n);
});
