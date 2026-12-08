// Alex's walkthrough 2026-12-01: a rewrite asking for two times came back word for word the same; out of office and
// "check back later" never get a reply, they get ONE follow-up on the right day. Fakes only: Airtable, Claude,
// EmailBison and the calendar service are local servers; nothing real is called and nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { EMAILS, EF, RA, SETTINGS, REPLY_LEARNING } from '../src/agents/emailsFields.js';
import { DECISIONS } from '../src/decisions/fields.js';
import { ACTIVITY } from '../src/activity.js';
import { NO_TIMES_NOTE, askWantsTimes, sameDraft } from '../src/agents/redo.js';
import { laterPlan, datesIn, relativeDay, nyDay } from '../src/agents/laterFollowup.js';
import { draftEvents } from '../src/hq/draftHistory.js';
import { trailOf } from '../src/hq/inboxThread.js';
import { toRow, tabOf } from '../src/hq/inbox.js';
import { memberInbox, aggregateNeeds } from '../src/hq/needs.js';
import { priorityLabelOf } from '../src/hq/inboxSummary.js';
import { timesInDraft, draftProblems } from '../src/agents/draftRules.js';
import { safeTz, pickTwo, freeSlots } from '../src/agents/calendar.js';
import { formatMeetingTime } from '../src/hq/replierMore.js';
import { stopEntries, sheetOf } from '../src/agents/stopList.js';
import { wantsSameDay, sameDayToClient } from '../src/agents/sameDayAlert.js';
import { startFakeBison, type FakeBison, fakeOwnKeys } from './fakes/bison.js';
import { laterChoice, laterSendDecision } from '../src/agents/laterFollowup.js';
import { parseSettings } from '../src/agents/settings.js';
import { categoriesOf, categoryWrite } from '../src/hq/replier.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WS = 'recJx0WwHsdsvcVIN', ROW = 'recEMAILREWRITE01';
/** The calendar Alex read on the server (calendar-test recJx0WwHsdsvcVIN): 4 open times, NO time zone. */
const SLOTS = ['2026-12-02T19:30:00.000Z', '2026-12-02T20:00:00.000Z', '2026-12-03T17:00:00.000Z', '2026-12-03T20:30:00.000Z'];
/** The client's Calendar Settings: custom format, day Short, MM/DD, joiner "@", am/pm lowercase, omit :00. */
const CUSTOM = { customFormat: true, day: 'Short', date: 'MM/DD', joiner: '@', ampm: 'Lowercase', timezoneStyle: 'Lowercase', omitZero: true };
const OLD = 'Hi Jane,\n\nHappy to walk you through it. What does your week look like?';
const ASK = 'Offer two specific times from the calendar list instead of a link or a vague ask.';

// ---------- pure ----------
test('1c: no calendar time zone falls back to the office zone, else New York; the custom format writes the slots', () => {
  assert.equal(safeTz(null, 'America/Chicago'), 'America/Chicago');
  assert.equal(safeTz('', ''), 'America/New_York');
  assert.equal(safeTz('Not/AZone', 'also bad'), 'America/New_York');
  assert.deepEqual(pickTwo(SLOTS, ''), ['2026-12-02T19:30:00.000Z', '2026-12-03T17:00:00.000Z'], 'an empty zone never throws');
  assert.equal(formatMeetingTime(CUSTOM, 'America/New_York', SLOTS[0]), 'Wed, 12/2 @ 2:30pm est');
  assert.equal(formatMeetingTime(CUSTOM, 'America/New_York', SLOTS[2]), 'Thu, 12/3 @ 12pm est');
  // The reply rule counts custom-format times (they were invisible to it before: "@" was not a joiner).
  assert.equal(timesInDraft('Would Wed, 12/2 @ 2:30pm est or Thu, 12/3 @ 12pm est work?', ['Wed, 12/2 @ 2:30pm est', 'Thu, 12/3 @ 12pm est']), 2);
  assert.deepEqual(draftProblems({ draft: 'Would Wed, 12/2 @ 2:30pm est or Thu, 12/3 @ 12pm est work for a call?', intent: 'Interested', times: ['Wed, 12/2 @ 2:30pm est', 'Thu, 12/3 @ 12pm est'], link: '', prospect: 'sure' }), []);
  assert.ok(askWantsTimes(ASK) && askWantsTimes('offer two specific times from the calendar') && !askWantsTimes('make it shorter'));
  assert.ok(sameDraft('Hi  Jane,\nok', 'hi jane, ok') && !sameDraft('a', 'b'));
});

test('1c: a few open times used up by other drafts still give two times (offered twice beats none)', { skip }, async () => {
  const db = createPool(url!); await migrate(db);
  try {
    await db.query(`DELETE FROM offered_slots WHERE ws_rec=$1`, [WS]);
    for (const [i, s] of SLOTS.entries()) await db.query(`INSERT INTO offered_slots (ws_rec, slot, email_record) VALUES ($1,$2,$3)`, [WS, s, `recOTHER0000000${i}`]);
    const free = await freeSlots(db, WS, SLOTS, ROW);
    assert.equal(free.length, 4, 'all four come back (taken ones after any untaken)');
    await db.query(`DELETE FROM offered_slots WHERE ws_rec=$1 AND slot=$2`, [WS, SLOTS[3]]);
    await db.query(`DELETE FROM offered_slots WHERE ws_rec=$1 AND slot=$2`, [WS, SLOTS[1]]);
    assert.deepEqual(await freeSlots(db, WS, SLOTS, ROW), [SLOTS[1], SLOTS[3]], 'two untaken: only those');
    await db.query(`DELETE FROM offered_slots WHERE ws_rec=$1`, [WS]);
  } finally { await db.end(); }
});

test('5a/5b: the follow-up day comes from the message (out of office: the day after; check back: that date)', () => {
  const now = Date.parse('2026-12-01T15:00:00Z'); // Tue Dec 1, 10am ET
  const today = nyDay(now);
  assert.deepEqual(datesIn('Out of the office until January 1.\nOn Mon, Nov 30, Alex wrote:\n> see you December 9', today).map((x) => x.day), ['2027-01-01'], 'quoted history ignored; January next year');
  let p = laterPlan({ type: 'Out of Office', text: "I'm out of the office until January 1 with limited email.", now });
  assert.equal(p.day, '2027-01-04', 'Jan 1 + 1 = Sat Jan 2 → Monday Jan 4');
  assert.equal(p.due, '2027-01-04T14:00:00.000Z');
  assert.equal(p.label, 'Follow-up scheduled Mon, Jan 4 (back from OOO)');
  p = laterPlan({ type: 'Out of Office', text: 'Away from Dec 3 through 12/9, back on December 10.', now });
  assert.equal(p.day, '2026-12-11', 'the last date is the return');
  p = laterPlan({ type: 'Out of Office', text: 'I am currently out of the office.', now });
  assert.equal(p.day, '2026-12-08'); assert.match(p.label, /no return date given/);
  p = laterPlan({ type: 'Out of Office', text: 'Out this week.', followUpOn: '2026-12-07', now });
  assert.equal(p.day, '2026-12-08', "Echo's return date when the text has none");
  assert.equal(relativeDay('Not now. Check back in 3 months please.', today), '2027-03-01');
  p = laterPlan({ type: 'Check Back Later', text: 'Not now. Check back in 3 months please.', now });
  assert.equal(p.day, '2027-03-01'); assert.equal(p.label, 'Follow-up scheduled Mon, Mar 1 (asked to check back)');
  assert.equal(laterPlan({ type: 'Check Back Later', text: 'Reach out after the new year', now }).day, '2027-01-05');
  assert.equal(laterPlan({ type: 'Check Back Later', text: 'Try me again next quarter', now }).day, '2027-01-05');
  assert.equal(laterPlan({ type: 'Check Back Later', text: 'Busy, maybe later.', now }).day, '2026-12-08', '7 days when no date is named (Alex 2026-12-01)');
});

test('4: the Inbox tag is the reply type again (grey); the five classifications stay in the replier settings', () => {
  const t = (intent: string) => priorityLabelOf({ priority: 4, intent, kind: 'reply' });
  assert.deepEqual(['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection', 'Not Interested', 'Out of Office', 'Check Back Later', 'Referred', 'Do Not Contact'].map(t),
    ['Interested', 'Info request', 'Meeting request', 'Cost objection', 'Process objection', 'Not interested', 'Out of office', 'Follow up later', 'Referred', 'Unsubscribe']);
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Interested', kind: 'followup', followup: 2 }), 'Follow-up 2 due');
});

test('3e/3a: the stop-response sheet and the same-day owner', () => {
  assert.equal(sheetOf('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit#gid=42').id, '1AbCdEfGhIjKlMnOpQrStUvWx');
  assert.equal(sheetOf('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit#gid=42').gid, 42);
  assert.equal(sheetOf('https://evil.example/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWx').id, '');
  const l = stopEntries([['Name', 'STOP_RESPONSE'], ['Bob', 'bob@acme.com'], ['', '@spam.io'], ['x', 'other.org']]);
  assert.deepEqual([...l.emails], ['bob@acme.com']); assert.deepEqual([...l.domains].sort(), ['other.org', 'spam.io']);
  assert.equal(sameDayToClient({ alerts: true, owner: '' }), true, 'the client by default');
  assert.equal(sameDayToClient({ alerts: true, owner: 'Client' }), true);
  assert.equal(sameDayToClient({ alerts: true, owner: 'Inbox manager' }), false, 'an older saved owner is kept');
  assert.equal(sameDayToClient({ alerts: false, owner: '' }), false);
  assert.equal(wantsSameDay(true, 'Can you call me today? 555-1234'), true);
  assert.equal(wantsSameDay(true, 'Thursday works.\n\nOn Mon, Alex wrote:\n> can we talk today'), false, 'quoted history is not their ask');
  assert.equal(wantsSameDay(false, 'call me today'), false, "Echo's flag is needed too");
});

test('5b: a check-back follow-up due today is a To-do line', () => {
  const now = Date.parse('2027-03-01T15:00:00Z');
  const rows = [
    { tab: 'waiting', pressed: '', kind: 'reply', at: '', scheduledLine: 'Follow-up scheduled Mon, Mar 1 (asked to check back)', nextFollowUp: '2027-03-01T14:00:00.000Z', prospect: 'Jane Doe', client: 'Acme' },
    { tab: 'waiting', pressed: '', kind: 'reply', at: '', scheduledLine: 'Follow-up scheduled Mon, Mar 8 (back from OOO)', nextFollowUp: '2027-03-08T14:00:00.000Z', prospect: 'Bob', client: 'Acme' },
  ] as any[];
  const ib = memberInbox(rows, now);
  assert.deepEqual(ib.later, ['Jane Doe (Acme): asked us to check back']);
  const items = aggregateNeeds({ owner: false, decisions: [], issues: [], signups: 0, asks: [], inbox: ib, now });
  const line = items.find((i) => i.key === 'inbox-later');
  assert.ok(line, 'one To-do line');
  assert.match(line!.title, /1 follow-up due today/);
  assert.match(String(line!.why), /Jane Doe \(Acme\): asked us to check back/);
});

test('1b: a "rewrite" that came back word for word the same reads as "couldn\'t make that change"', () => {
  const ev = (id: number, kind: string, text: string, ask = '') => ({ id, kind, by: kind === 'rewrite_ask' ? 'Josh' : 'Echo', role: 'member', text, ask, jobId: null, auto: false, at: `2026-12-01T15:0${id}:00.000Z`, who: kind === 'rewrite_ask' ? 'Josh (VA)' : 'Echo' }) as any;
  const trail = trailOf([], [ev(1, 'rewrite_ask', OLD, ASK), ev(2, 'rewrite_done', OLD)]);
  assert.equal(trail.length, 2);
  assert.match(trail[1].what, /^Echo couldn't make that change: the new draft came back word for word the same/);
  assert.equal(trail[1].tone, 'fail');
  assert.equal(trailOf([], [ev(1, 'rewrite_ask', OLD, ASK), ev(2, 'rewrite_done', 'Hi Jane, Wed or Thu?')])[1].what, 'Rewrote the draft');
});

// ---------- the drafting stages, end to end with fakes ----------
let db: Db, bison: FakeBison;
let atServer: http.Server, claudeServer: http.Server, calServer: http.Server, atUrl = '', claudeUrl = '', calUrl = '';
let tables: Record<string, Record<string, Record<string, unknown>>>;
let claude: { calls: number; answer: (prompt: string) => Record<string, unknown> };
let cal: { free: string[]; connected: boolean; calls: number };

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    airtableApiKey: 'at', airtableBaseUrl: atUrl, anthropicApiKey: 'sk-test', anthropicBaseUrl: claudeUrl, knowledgeDir: REPO,
    emailBisonKeys: { dulcy: bison.key, ...fakeOwnKeys() }, emailBisonBaseUrl: bison.url,
    calendarUrl: calUrl, calendarReaderToken: 'r'.repeat(40), calendarBookerToken: 'b'.repeat(40), slackBotToken: undefined,
    dryRun: false, liveStages: ['sean.draft', 'sean.followup'], ...over };
}
async function run(kind: string, input: Record<string, unknown>, conf = cfg()) {
  const q = await enqueue(db, { kind, recordId: String(input.redo ?? 'sean'), input, dryRun: false, maxAttempts: 3, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
const lastOutcome = async () => (await draftEvents(db, ROW)).filter((e) => e.kind === 'rewrite_done' || e.kind === 'rewrite_failed').pop();
function thread(over: Record<string, unknown> = {}) {
  return {
    [EF.leadName]: 'Jane Doe', [EF.leadEmail]: 'jane@acme.com', [EF.company]: 'Acme', [EF.subject]: 'Re: idea', [EF.workspace]: '66', [EF.replyId]: '555', [EF.replyUuid]: 'uuid-1',
    [EF.latestReplyAt]: new Date(Date.now() - 3_600_000).toISOString(), [EF.latestReply]: 'Sounds interesting, how does it work?', [EF.history]: 'Us: idea?\nJane: Sounds interesting, how does it work?',
    [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadStatus]: 'Interested', [EF.stage]: 'In Conversation', [RA.clients]: [WS], ...over,
  };
}
const reply = (draft: string, over: Record<string, unknown> = {}) => ({ action: 'reply', intent: 'Interested', reason: 'answer and move to a call', they_said: 'asked how it works', draft, question_for_alex: '', confidence: 80, follow_up_on: '', time_choice: 'none', chosen_time: '', ready_to_sign: false, ...over });

before(async () => {
  bison = await startFakeBison();
  atServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const table = u.pathname.split('/')[3];
    const rows = (tables[table] ??= {});
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      const f = u.searchParams.get('filterByFormula') ?? '';
      let out = Object.entries(rows);
      const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
      if (ids.length) out = out.filter(([id]) => ids.includes(id));
      else if (table === EMAILS) {
        if (/\{Dulcy Reply Agent State\}='Scheduled',\{Dulcy Reply Agent Due At\}/.test(f)) out = out.filter(([, r]) => r[RA.state] === 'Scheduled' && Date.parse(String(r[RA.dueAt])) < Date.now());
        else if (/Last Email Sent By Prospect/.test(f)) out = out.filter(([, r]) => r[EF.lastSent] === 'Last Email Sent By Prospect' && r[RA.state] !== 'Scheduled');
        else out = [];
      } else if (table === SETTINGS) out = out.filter(([, r]) => r['Workspace Record ID'] === /\{Workspace Record ID\}='(rec\w+)'/.exec(f)?.[1]);
      else out = [];
      return res.end(JSON.stringify({ records: out.map(([id, fields]) => ({ id, fields })) }));
    }
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body);
      res.end(JSON.stringify({ records: b.records.map((r: any) => {
        if (req.method === 'PATCH') { Object.assign(rows[r.id] ??= {}, r.fields); return r; }
        const id = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[id] = { ...r.fields }; return { id, fields: r.fields };
      }) }));
    });
  });
  claudeServer = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      claude.calls++;
      const j = JSON.parse(body || '{}');
      const prompt = JSON.stringify([j.system, j.messages]);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: JSON.stringify(claude.answer(prompt)) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 10, output_tokens: 10 } }));
    });
  });
  // The calendar service as Alex's server answered: Connected (Calendly), NO time zone, 4 open times.
  calServer = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      cal.calls++;
      res.setHeader('content-type', 'application/json');
      if (p === '/calendar/admin/status') return res.end(JSON.stringify({ status: cal.connected ? 'Connected' : 'Not Connected', canBook: true, provider: 'calendly', timezone: null }));
      if (p === '/calendar/admin/availability') {
        if (!cal.connected) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'Calendar is not connected' })); }
        return res.end(JSON.stringify({ collection: cal.free.map((s) => ({ start_time: s, status: 'available' })), connection: { timezone: null, provider: 'calendly' } }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  for (const s of [atServer, claudeServer, calServer]) await new Promise<void>((r) => s.listen(0, r));
  atUrl = `http://127.0.0.1:${(atServer.address() as any).port}`; claudeUrl = `http://127.0.0.1:${(claudeServer.address() as any).port}`; calUrl = `http://127.0.0.1:${(calServer.address() as any).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { bison.close(); atServer.close(); claudeServer.close(); calServer.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = { [EMAILS]: {}, [DECISIONS]: {}, [ACTIVITY]: {}, [REPLY_LEARNING]: {}, [SETTINGS]: {
    recSetDulcy: { 'Workspace Record ID': WS, Enabled: true, 'Calendar Settings JSON': JSON.stringify(CUSTOM), 'Office Start': '09:00', 'Office End': '18:00' },
  } };
  // Like the model: writes the two "Times to offer" it was given into the draft.
  claude = { calls: 0, answer: (prompt) => {
    const m = /Times to offer \(from the client's own calendar[^)]*\): (.+?) or (.+?)\.(?:\\n|")/.exec(prompt);
    return reply(m ? `Hi Jane,\n\nIt's a short call. Would ${m[1]} or ${m[2]} work?` : OLD);
  } };
  cal = { free: [...SLOTS], connected: true, calls: 0 };
  (bison as any).threads = { 555: { current_reply: { id: 555, from_email_address: 'jane@acme.com', from_name: 'Jane', sender_email_id: 77 }, older_messages: [], newer_messages: [] } };
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, sean_drafts, offered_slots, hq_draft_events RESTART IDENTITY CASCADE');
});

test('coordinator data: 4 slots, no time zone, custom format → "offer two specific times" gives a draft with 2 of those times', { skip }, async () => {
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: OLD, [RA.policy]: '{}' });
  const j = await run('sean.draft', { redo: ROW, ask: 'offer two specific times from the calendar' });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const draft = String(tables[EMAILS][ROW][RA.draft]);
  assert.notEqual(draft, OLD, 'the draft changed');
  assert.match(draft, /Wed, 12\/2 @ 2:30pm est/, 'the first slot in the client format, New York (no calendar zone, no office zone)');
  assert.match(draft, /Thu, 12\/3 @ 12pm est/, 'another day, :00 left out');
  assert.equal(timesInDraft(draft, ['Wed, 12/2 @ 2:30pm est', 'Thu, 12/3 @ 12pm est']), 2);
  const pol = JSON.parse(String(tables[EMAILS][ROW][RA.policy]));
  assert.deepEqual(pol.calendarEvidence.times, ['Wed, 12/2 @ 2:30pm est', 'Thu, 12/3 @ 12pm est']);
  assert.equal((await lastOutcome())?.kind, 'rewrite_done');
});

test('1c: the office time zone from the replier settings is used when the calendar gives none', { skip }, async () => {
  tables[SETTINGS].recSetDulcy.Timezone = 'America/Chicago';
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: OLD, [RA.policy]: '{}' });
  const j = await run('sean.draft', { redo: ROW, ask: ASK });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(String(tables[EMAILS][ROW][RA.draft]), /Wed, 12\/2 @ 1:30pm cst or Thu, 12\/3 @ 11am cst/);
});

test('1a: times asked for but the calendar gives none → rewrite_failed with a plain note; no Claude call, draft unchanged', { skip }, async () => {
  cal.free = [];
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: OLD, [RA.policy]: '{}' });
  const j = await run('sean.draft', { redo: ROW, ask: ASK });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const o = await lastOutcome();
  assert.equal(o?.kind, 'rewrite_failed');
  assert.equal(o?.text, NO_TIMES_NOTE);
  assert.equal(claude.calls, 0, 'no model call for a rewrite that cannot be made');
  assert.equal(tables[EMAILS][ROW][RA.draft], OLD);
  // The calendar read failing says the same.
  cal.connected = false; cal.free = [...SLOTS];
  await db.query('TRUNCATE jobs, steps, receipts, events, hq_draft_events RESTART IDENTITY CASCADE');
  await run('sean.draft', { redo: ROW, ask: ASK });
  assert.equal((await lastOutcome())?.text, NO_TIMES_NOTE);
});

test('1b: the model returns the same draft → rewrite_failed "Echo couldn\'t make that change", nothing rewritten', { skip }, async () => {
  claude.answer = () => reply(OLD);
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: OLD, [RA.policy]: '{}' });
  const j = await run('sean.draft', { redo: ROW, ask: 'make it friendlier' });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const o = await lastOutcome();
  assert.equal(o?.kind, 'rewrite_failed');
  assert.match(String(o?.text), /^Echo couldn't make that change: the new draft came back word for word the same/);
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'no new card for a no-op');
});

test('5a: out of office → no reply, ONE follow-up the day after they are back; shown in the Inbox; drafted when due', { skip }, async () => {
  tables[EMAILS][ROW] = thread({ [RA.intent]: 'Out of Office', [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: "I'm out of the office until January 5, 2027 with limited access to email." });
  claude.answer = () => { throw new Error('no model call for an out-of-office reply'); };
  const j = await run('sean.draft', {});
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claude.calls, 0);
  const row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Scheduled');
  assert.equal(row[RA.draft], '', 'no reply, no "no rush" note');
  assert.equal(row[RA.followupType], 'Out of Office');
  assert.equal(row[RA.dueAt], '2027-01-06T14:00:00.000Z', 'Wed Jan 6, the day after Jan 5');
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'no card');
  const inbox = toRow({ id: ROW, fields: { ...row, [RA.updatedAt]: new Date().toISOString() } }, { rec: new Map([[WS, 'Dulcy']]), bison: new Map() })!;
  assert.equal(inbox.tab, 'waiting');
  assert.equal(inbox.category, 'followups');
  assert.equal(inbox.scheduledLine, 'Follow-up scheduled Wed, Jan 6 (back from OOO)');
  assert.match(inbox.summary.next, /^Follow-up scheduled Wed, Jan 6 \(back from OOO\)\. No reply was sent/);
  // A newer prospect message after the schedule is a reply again (not hidden under Follow-ups).
  assert.equal(tabOf({ ...row, [RA.updatedAt]: '2026-12-01T00:00:00.000Z', [EF.latestReplyAt]: '2026-12-02T00:00:00.000Z', [RA.intent]: 'Interested' }), 'nodraft');

  // The day comes (follow-up plan OFF for this client: the asked-for follow-up still goes, and waits for a person).
  tables[SETTINGS].recSetDulcy['Follow-up Plan JSON'] = JSON.stringify({ enabled: false });
  row[RA.dueAt] = new Date(Date.now() - 60_000).toISOString();
  claude.answer = () => reply('Hi Jane, welcome back. Still keen to see how it works?', { intent: 'Out of Office' });
  const f = await run('sean.followup', {});
  assert.equal(f.job.status, 'succeeded', f.job.error ?? '');
  assert.equal(row[RA.state], 'Needs Approval');
  assert.match(String(row[RA.draft]), /welcome back/);
  assert.equal(row[RA.humanAction], 'None', 'never sent by itself here');
});

test('5b: "check back in 3 months" → no reply, follow-up scheduled on that date (Echo classified it)', { skip }, async () => {
  tables[EMAILS][ROW] = thread({ [EF.latestReply]: 'Not a priority right now. Check back in 3 months.' });
  const in3 = new Date(Date.now() + 92 * 86_400_000).toISOString().slice(0, 10);
  claude.answer = () => reply('', { action: 'skip', intent: 'Check Back Later', follow_up_on: in3 });
  const j = await run('sean.draft', {});
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Scheduled');
  assert.equal(row[RA.followupType], 'Check Back Later');
  const day = String(row[RA.dueAt]).slice(0, 10);
  const diff = (Date.parse(day) - Date.now()) / 86_400_000;
  assert.ok(diff > 85 && diff < 96, `about 3 months out (${day})`);
  assert.match(JSON.parse(String(row[RA.policy])).scheduledLabel, /^Follow-up scheduled .* \(asked to check back\)$/);
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'never lost, never answered');
  const r = toRow({ id: ROW, fields: { ...row, [RA.updatedAt]: new Date().toISOString() } }, { rec: new Map([[WS, 'Dulcy']]), bison: new Map() })!;
  assert.equal(r.category, 'followups');
  assert.equal(r.nextFollowUp, row[RA.dueAt]);
});

test('5b2: an engaged "slammed until the holidays" is answered now and tries to book after (Alex 2026-12-08, Chris Parsons)', { skip }, async () => {
  // Already tagged Check Back Later by the intake: it still goes to Echo (only out of office skips the draft).
  tables[EMAILS][ROW] = thread({ [RA.intent]: 'Check Back Later', [EF.latestReply]: "Watched the video, interested. I'm slammed until the holidays though, can't commit for two weeks." });
  let asked = 0;
  claude.answer = () => { asked++; return reply('Hi Jane,\n\nNo stress, that makes sense.\n\nHow about the week of January 5? Would Tuesday the 6th work?', { intent: 'Check Back Later', follow_up_on: '2027-01-05' }); };
  const j = await run('sean.draft', {});
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(asked, 1, 'Echo drafted it (not scheduled without a draft)');
  const row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Needs Approval', String(row[RA.seanReason]));
  assert.match(String(row[RA.draft]), /January 5/);
  assert.notEqual(row[RA.followupType], 'Check Back Later', 'not parked as a later follow-up');
  assert.equal(JSON.parse(String(row[RA.policy])).followUpOn, '2027-01-05', 'if he does not answer, the next follow-up waits until then');
});

test('5c: not interested follows the replier "Not interested" switch', { skip }, async () => {
  const ni = thread({ [RA.intent]: 'Not Interested', [EF.leadStatus]: 'Not Interested', [EF.latestReply]: 'Not interested, thanks.' });
  tables[EMAILS][ROW] = { ...ni };
  claude.answer = () => reply('Thanks Jane, understood. Mind if I ask what made it a no?', { intent: 'Not Interested' });
  await run('sean.draft', {});
  assert.equal(claude.calls, 0, 'off (the default): not answered, no model call');
  assert.notEqual(tables[EMAILS][ROW][RA.state], 'Needs Approval');
  // Turned on (Not Interested in the reply types + the courtesy reply on): one courtesy draft for a person.
  tables[SETTINGS].recSetDulcy['Not Interested Nudge'] = true;
  tables[SETTINGS].recSetDulcy['Enabled Reply Types'] = ['Interested', 'Not Interested'];
  tables[EMAILS][ROW] = { ...ni, [EF.latestReplyAt]: new Date(Date.now() - 1_800_000).toISOString() };
  await run('sean.draft', {});
  assert.equal(tables[EMAILS][ROW][RA.state], 'Needs Approval');
  assert.match(String(tables[EMAILS][ROW][RA.draft]), /what made it a no/);
});

// ---------- Follow-up later: Auto-send / Draft / Skip again (Alex 2026-12-02: "I'd rather it go back to auto-send, draft or skip") ----------
/** The settings row fields HQ writes for a set of choices (categoryWrite: the old fields + Routing Settings JSON). */
function laterRow(choice: 'auto' | 'draft' | 'skip', over: Record<string, unknown> = {}) {
  const cats = { Interested: 'draft', 'Info Request': 'draft', 'Meeting Request': 'draft', 'Cost Objection': 'draft', 'Process Objection': 'draft', 'Not Interested': 'skip', 'Out of Office': choice, 'Check Back Later': choice, Referred: 'draft', 'Wrong Person': 'skip' } as const;
  const w = categoryWrite(cats, '');
  return { 'Workspace Record ID': WS, Enabled: true, 'Calendar Settings JSON': JSON.stringify(CUSTOM), 'Office Start': '09:00', 'Office End': '18:00',
    'Enabled Reply Types': w.values.replyTypes, 'Always Require Human Review': w.values.alwaysReview, 'OOO Mode': w.values.oooMode, 'Routing Settings JSON': w.routing,
    'Minimum Auto Confidence': 0.9, ...over };
}

test('Follow-up later choice: Draft by default; Skip and Auto-send read back as saved; auto only at or above the threshold', () => {
  assert.equal(laterChoice(parseSettings(null), 'Out of Office'), 'draft', 'no settings row = Draft');
  const plain = parseSettings({ 'Workspace Record ID': WS, Enabled: true });
  assert.equal(laterChoice(plain, 'Out of Office'), 'draft', 'an existing client with nothing set stays Draft');
  assert.equal(laterChoice(plain, 'Check Back Later'), 'draft');
  assert.equal(laterChoice(parseSettings({ Enabled: true, 'Enabled Reply Types': ['Interested'] }), 'Out of Office'), 'draft', 'OOO not ticked as a reply type is still Draft (never answered anyway)');
  assert.deepEqual([categoriesOf({})['Out of Office'], categoriesOf({})['Check Back Later']], ['draft', 'draft'], 'the HQ page shows Draft for an empty row');
  for (const c of ['auto', 'draft', 'skip'] as const) {
    const s = parseSettings(laterRow(c));
    assert.equal(laterChoice(s, 'Out of Office'), c, `Out of Office ${c} round-trips through the stored settings`);
    assert.equal(laterChoice(s, 'Check Back Later'), c, `Check Back Later ${c} round-trips`);
  }
  const auto = parseSettings(laterRow('auto'));
  const d = (confidence: number) => ({ action: 'reply', confidence, draft: 'Hi Jane, welcome back.' });
  assert.equal(laterSendDecision(auto, 'Out of Office', d(95), 0).auto, true);
  assert.equal(laterSendDecision(auto, 'Out of Office', d(80), 0).auto, false, 'OOO Mode = Auto Send no longer skips the confidence check');
  assert.match(laterSendDecision(auto, 'Check Back Later', d(80), 0).why, /confidence 80% is under the client's 90%/);
  assert.equal(laterSendDecision(auto, 'Out of Office', d(95), 0, false).auto, false, 'engine auto-send switch off');
  assert.equal(laterSendDecision(parseSettings(laterRow('draft')), 'Out of Office', d(100), 0).auto, false, 'Draft always waits for a person');
  assert.equal(laterSendDecision(parseSettings(laterRow('skip')), 'Out of Office', d(100), 0).auto, false);
});

test('Follow-up later = Draft (default): armed, and on the day it waits for a person even when Echo is sure', { skip }, async () => {
  tables[SETTINGS].recSetDulcy = laterRow('draft');
  tables[EMAILS][ROW] = thread({ [RA.intent]: 'Out of Office', [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: "I'm out of the office until January 5, 2027." });
  await run('sean.draft', {});
  const row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Scheduled'); assert.equal(row[RA.followupType], 'Out of Office'); assert.equal(row[RA.draft], '', 'nothing right away');
  row[RA.dueAt] = new Date(Date.now() - 60_000).toISOString();
  claude.answer = () => reply('Hi Jane, welcome back. Still keen to see how it works?', { intent: 'Out of Office', confidence: 99 });
  await run('sean.followup', {});
  assert.equal(row[RA.state], 'Needs Approval');
  assert.equal(row[RA.humanAction], 'None', 'Draft: waits for a person');
  assert.equal(Object.keys(tables[DECISIONS]).length, 1, 'one card for a person');
});

test('Follow-up later = Skip: no later message is scheduled; one scheduled before the switch is closed with no model call', { skip }, async () => {
  tables[SETTINGS].recSetDulcy = laterRow('skip');
  tables[EMAILS][ROW] = thread({ [RA.intent]: 'Out of Office', [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: "I'm out of the office until January 5, 2027." });
  claude.answer = () => { throw new Error('no model call'); };
  const j = await run('sean.draft', {});
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  let row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Skipped', 'not armed');
  assert.equal(row[RA.dueAt], null); assert.equal(row[RA.followupType], 'None'); assert.equal(row[RA.draft], '');
  assert.match(String(row[RA.seanReason]), /Follow-up later: Skip/);
  // Check back later that the model classified: not armed either.
  tables[EMAILS][ROW] = thread({ [EF.latestReply]: 'Not now. Check back in 3 months.', [EF.latestReplyAt]: new Date(Date.now() - 1_800_000).toISOString() });
  claude.answer = () => reply('', { action: 'skip', intent: 'Check Back Later', follow_up_on: '' });
  await run('sean.draft', {});
  assert.equal(tables[EMAILS][ROW][RA.state], 'Skipped');
  // Armed while it was Draft, then switched to Skip: on the day nothing is drafted and the thread is closed.
  claude.calls = 0; claude.answer = () => { throw new Error('no model call'); };
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Scheduled', [RA.followupType]: 'Out of Office', [RA.dueAt]: new Date(Date.now() - 60_000).toISOString(), [RA.policy]: '{}' });
  await run('sean.followup', {});
  row = tables[EMAILS][ROW];
  assert.equal(claude.calls, 0);
  assert.equal(row[RA.state], 'Thread Complete');
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'no card');
});

test('Follow-up later = Auto-send: armed (nothing right away); on the day it sends by itself only at or above the threshold', { skip }, async () => {
  tables[SETTINGS].recSetDulcy = laterRow('auto', { 'Follow-up Plan JSON': JSON.stringify({ enabled: false }) });
  tables[EMAILS][ROW] = thread({ [RA.intent]: 'Out of Office', [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: "I'm out of the office until January 5, 2027." });
  await run('sean.draft', {});
  const row = tables[EMAILS][ROW];
  assert.equal(row[RA.state], 'Scheduled', 'armed'); assert.equal(row[RA.draft], ''); assert.equal(row[RA.humanAction], 'None', 'nothing sent right away');
  // The day comes and Echo is sure (95% at or above 90%): set to send by itself (plan off: the asked-for message still goes).
  row[RA.dueAt] = new Date(Date.now() - 60_000).toISOString();
  claude.answer = () => reply('Hi Jane, welcome back. Still keen to see how it works?', { intent: 'Out of Office', confidence: 95 });
  await run('sean.followup', {});
  assert.equal(row[RA.humanAction], 'Approve Draft', 'auto-send on the day');
  assert.equal(JSON.parse(String(row[RA.policy])).auto, true);
  assert.equal(Object.keys(tables[DECISIONS]).length, 0, 'no card when it sends by itself');
  // Under the threshold (80% under 90%): it waits for a person.
  tables[EMAILS][ROW] = thread({ [RA.state]: 'Scheduled', [RA.followupType]: 'Check Back Later', [RA.dueAt]: new Date(Date.now() - 120_000).toISOString(), [RA.policy]: '{}' });
  claude.answer = () => reply('Hi Jane, you asked me to check back. Is now a better time?', { intent: 'Check Back Later', confidence: 80 });
  await run('sean.followup', {});
  const low = tables[EMAILS][ROW];
  assert.equal(low[RA.state], 'Needs Approval');
  assert.equal(low[RA.humanAction], 'None', 'under the threshold: a person decides');
  assert.match(JSON.parse(String(low[RA.policy])).reviewWhy, /confidence 80% is under the client's 90%/);
});
