// Echo queues Inbox drafts from chat (Alex 2026-12-03: "well i mean in the inbox hes the inbox manager?"). The inbox
// manager (role member) or the owner asks Echo in chat; Echo writes the drafts onto the Emails rows as drafts waiting for
// a person's Send: no card, no approval, never sent. Fakes only: a fake Airtable and model, no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { EMAILS, EF, RA, SETTINGS } from '../src/agents/emailsFields.js';
import { DECISIONS } from '../src/decisions/fields.js';
import { QUEUE_DRAFTS_TOOL, QUEUE_FIELDS, QUEUE_LIMITS, draftCheck, queueDrafts, rowsForLeads, queueSkip, queuedFields, queueDraftsGuide, type Drafter, type QueueCtx } from '../src/hq/chatQueueDrafts.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
let ownerId = 0, memberId = 0;
const NOW = new Date('2026-12-03T17:00:00Z');
const WS_REC = 'recWSTWENTYWEST01';

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
const OWNER = () => ({ id: ownerId, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const });
const MEMBER = () => ({ id: memberId, email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const });

/** A replied-to thread: the prospect wrote last, interested, no draft yet. */
const thread = (n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  [EF.leadName]: `Prospect ${n}`, [EF.leadEmail]: `p${n}@acme${n}.com`, [EF.company]: `Acme ${n}`, [EF.workspace]: 12, [EF.replyId]: 5000 + n,
  [EF.latestReply]: 'Sounds interesting, what does it cost?', [EF.latestReplyAt]: '2026-12-01T15:00:00.000Z', [EF.lastSent]: 'Last Email Sent By Prospect',
  [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested', [RA.state]: 'Skipped', [RA.humanAction]: 'None', [RA.clients]: [WS_REC], ...extra,
});
const rid = (n: number) => `recROW${String(n).padStart(11, '0')}`;

function fakeAt(rows: Record<string, Record<string, unknown>>, settings: Record<string, unknown> | null = null) {
  const writes: { table: string; id: string; fields: Record<string, unknown> }[] = [];
  const creates: { table: string; fields: Record<string, unknown> }[] = [];
  return {
    rows, writes, creates,
    async list(table: string, formula = '') {
      if (table === SETTINGS) return settings ? [{ id: 'recSETTINGS000001', fields: settings }] : [];
      if (table !== EMAILS) return [];
      const ws = /\{Workspace ID \(Bison\)\}&''\)='(\d+)'/.exec(formula)?.[1];
      const want = [...formula.matchAll(/\{Leads Email\}&''\)\)='([^']+)'/g)].map((m) => m[1]);
      return Object.entries(rows).filter(([, f]) => String(f[EF.workspace]) === ws && want.includes(String(f[EF.leadEmail]).toLowerCase()))
        .sort((a, b) => String(b[1][EF.latestReplyAt]).localeCompare(String(a[1][EF.latestReplyAt]))).map(([id, f]) => ({ id, fields: { ...f } }));
    },
    async get(table: string, id: string) { return table === EMAILS && rows[id] ? { id, fields: { ...rows[id] } } : null; },
    async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ table, id, fields }); Object.assign(rows[id], fields); },
    async create(table: string, fields: Record<string, unknown>) { creates.push({ table, fields }); return 'recNEWNEWNEWNEW01'; },
  };
}
const ctx = (at: ReturnType<typeof fakeAt>, over: Partial<QueueCtx> = {}): QueueCtx => ({ db, at: at as any, cfg: cfg(), user: MEMBER(), agent: 'Echo', threadId: 1, now: NOW, stopCheck: async () => '', ...over });
const GOOD = 'Hi Sam,\n\nIt depends on volume, so the quickest way is a 15 minute call. Does Thursday work?\n\nBest,\nAlex';

before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_chat_threads, hq_chat_messages, hq_agent_writes, hq_draft_events, jobs RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'correct horse battery staple', 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE role='owner'`)).rows[0].id);
  memberId = Number((await db.query(`SELECT id FROM hq_users WHERE role='member'`)).rows[0].id);
});

// ---------- pure ----------
test('queue_drafts: bounded to 100 rows, never a send; the guide says no card and still never send', () => {
  assert.equal(QUEUE_DRAFTS_TOOL.name, 'queue_drafts');
  assert.equal(QUEUE_DRAFTS_TOOL.input_schema.properties.rows.maxItems, 100);
  assert.equal(QUEUE_LIMITS.rowsPerCall, 100);
  const g = queueDraftsGuide();
  assert.match(g, /no Decision card, no Alex approval/);
  assert.match(g, /Queued X for review, skipped Y \(why\)/);
  assert.match(g, /You still never send/);
});

test('queuedFields: only the draft fields, Human Action None (never Approve Draft), no Custom Reply, no lead or pipeline field', () => {
  const reply = queuedFields(thread(1), { draft: GOOD, reason: '', times: [], slots: [], link: '', followup: false, by: 'Josh', role: 'member', drafter: 'chat', now: NOW });
  for (const k of Object.keys(reply)) assert.ok(QUEUE_FIELDS.includes(k), k);
  assert.equal(reply[RA.state], 'Needs Approval');
  assert.equal(reply[RA.humanAction], 'None');
  assert.equal(reply[RA.customReply], undefined);
  for (const k of [EF.lastSent, EF.leadStatus, EF.stage, EF.dnc, RA.sentAt, RA.intent]) assert.equal(reply[k], undefined, k);
  const p = JSON.parse(String(reply[RA.policy]));
  assert.equal(p.kind, undefined); assert.equal(p.latestReplyAt, '2026-12-01T15:00:00.000Z'); assert.equal(p.queuedBy, 'Josh');
  const fu = queuedFields(thread(2, { [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.policy]: JSON.stringify({ seanFollowupsSent: 2 }) }), { draft: GOOD, reason: '', times: [], slots: [], link: '', followup: true, by: 'Josh', role: 'member', drafter: 'Echo', now: NOW });
  const q = JSON.parse(String(fu[RA.policy]));
  assert.deepEqual([q.kind, q.followupType, q.followupNumber, q.seanFollowupsSent], ['followup', 'No Response', 3, 2]);
});

test('queueSkip: stopped, handed, closed, pending, pressed, already answered, no reply id', () => {
  assert.equal(queueSkip(thread(1), false), '');
  assert.match(queueSkip(thread(1, { [EF.dnc]: true }), false), /unsubscribed/);
  assert.match(queueSkip(thread(1, { [EF.leadStatus]: 'Not Interested' }), false), /no follow-up/);
  assert.match(queueSkip(thread(1, { [EF.leadStatus]: 'Do Not Contact' }), false), /no follow-up/);
  assert.match(queueSkip(thread(1, { [EF.latestReply]: 'Please unsubscribe me' }), false), /asked to stop/);
  assert.match(queueSkip(thread(1, { [EF.clientHandling]: true }), false), /client handles/);
  assert.match(queueSkip(thread(1, { [EF.stage]: 'Booked Meeting' }), false), /closed/);
  assert.match(queueSkip(thread(1, { [RA.state]: 'Needs Approval', [RA.draft]: 'old draft' }), false), /already waiting/);
  assert.match(queueSkip(thread(1, { [RA.humanAction]: 'Approve Draft' }), false), /already pressed/);
  assert.match(queueSkip(thread(1, { [RA.state]: 'Thread Complete' }), true), /follow-ups for this thread are finished/);
  assert.match(queueSkip(thread(1, { [EF.lastSent]: 'Last Email Sent By Dulcy' }), false), /already replied after their last message/);
  assert.equal(queueSkip(thread(1, { [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.state]: 'Scheduled' }), true), '');
  assert.match(queueSkip(thread(1), true), /needs a reply, not a follow-up/);
  assert.match(queueSkip(thread(1, { [EF.replyId]: '' }), false), /no EmailBison reply id/);
});

test('draftCheck: placeholders, spintax and Echo\'s reply rules (draftProblems) block a draft', () => {
  const x = { intent: 'Interested', times: [], link: '', prospect: 'what does it cost?' };
  assert.equal(draftCheck(GOOD, x), '');
  assert.match(draftCheck('Hi, here is the [video link for Acme]. Talk soon', x), /placeholder/);
  assert.match(draftCheck('Hi {{first_name}}, quick one', x), /placeholder/);
  assert.match(draftCheck('Hi {there|friend}, quick one', x), /spintax/);
  assert.match(draftCheck('Just following up on my note. Free Thursday?', x), /reply rules: a canned follow-up phrase/);
  assert.match(draftCheck('Book here: https://calendly.com/alex/15min', x), /booking link this client does not allow/);
  assert.equal(draftCheck('Book here: https://calendly.com/alex/15min', { ...x, link: 'https://calendly.com/alex/15min', prospect: 'send me your calendar link' }), '');
  assert.match(draftCheck('', x), /empty/);
});

// ---------- the write ----------
test('Josh (member) asks Echo in chat to queue drafts: written onto the rows as pending drafts; no card, nothing sent', { skip }, async () => {
  const at = fakeAt({ [rid(1)]: thread(1), [rid(2)]: thread(2), [rid(3)]: thread(3, { [EF.dnc]: true }) });
  const seen: string[][] = [];
  const stables: string[] = [];
  const script: any[] = [
    { content: [{ type: 'tool_use', id: 'q1', name: 'queue_drafts', input: { rows: [{ id: rid(1), draft: GOOD }, { id: rid(2), draft: GOOD.replace('Sam', 'Jo') }, { id: rid(3), draft: GOOD }] } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Queued 2 for review, skipped 1 (unsubscribed).\nSources: Emails' }], stop_reason: 'end_turn' },
  ];
  const model: ChatModel = async (stable, _v, _m, tools) => { stables.push(stable[0]); seen.push(tools.map((t) => t.name)); return script.shift(); };
  const r = await chatTurn({ db, cfg: cfg(), at: at as any, model, user: MEMBER() }, { agent: 'Echo', message: 'queue follow-up drafts for these Twenty West replies so I can review and send' });
  assert.ok(seen[0].includes('queue_drafts'), 'a member\'s Echo chat has queue_drafts');
  assert.match(stables[0], /Inbox drafts are NOT behind a card/);
  assert.equal(r.reply.tools[0].note, 'queued 2, skipped 1');
  assert.deepEqual(at.writes.map((w) => w.id).sort(), [rid(1), rid(2)]);
  for (const w of at.writes) {
    assert.equal(w.table, EMAILS);
    for (const k of Object.keys(w.fields)) assert.ok(QUEUE_FIELDS.includes(k), `only draft fields: ${k}`);
    assert.equal(w.fields[RA.state], 'Needs Approval');
    assert.equal(w.fields[RA.humanAction], 'None', 'never Approve Draft: a person presses Send');
  }
  assert.equal(at.rows[rid(3)][RA.state], 'Skipped', 'the unsubscribed row is untouched');
  assert.equal(at.creates.filter((c) => c.table === DECISIONS).length, 0, 'no Decision card');
  assert.equal(Number((await db.query(`SELECT count(*) FROM jobs`)).rows[0].count), 0, 'nothing queued to send');
  const logged = (await db.query(`SELECT agent, by_name, action FROM hq_agent_writes ORDER BY id`)).rows;
  assert.deepEqual(logged.map((x) => [x.agent, x.by_name, x.action]), [['Echo', 'Josh', 'queue_reply_draft'], ['Echo', 'Josh', 'queue_reply_draft']]);
  assert.equal(Number((await db.query(`SELECT count(*) FROM hq_draft_events WHERE kind='echo_draft'`)).rows[0].count), 2, 'draft history shows them');
});

test('queue_drafts is offered to Echo for the owner and a member only: not other agents, not an asked agent, not a phone call', { skip }, async () => {
  const tools: string[][] = [];
  const model: ChatModel = async (_s, _v, _m, t) => { tools.push(t.map((x) => x.name)); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  const at = fakeAt({});
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Echo', message: 'q' });
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Atlas', message: 'q' });
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: OWNER() }, { agent: 'Echo', message: 'q', askedBy: 'Ada' });
  await chatTurn({ db, cfg: cfg(), at: at as any, model, user: MEMBER() }, { agent: 'Echo', message: 'q', phone: 'PHONE CALL' });
  assert.deepEqual(tools.map((t) => t.includes('queue_drafts')), [true, false, false, false]);
  await assert.rejects(queueDrafts(ctx(at, { agent: 'Atlas' }), { rows: [{ id: rid(1), draft: GOOD }] }), /only Echo/);
  await assert.rejects(queueDrafts(ctx(at, { user: { id: 9, name: 'Client', role: 'client' } as any }), { rows: [{ id: rid(1), draft: GOOD }] }), /owner or a team member/);
});

test('skip rules in one call: each row is queued or skipped with why; follow-ups only where we wrote last', { skip }, async () => {
  const rows: Record<string, Record<string, unknown>> = {
    [rid(1)]: thread(1),
    [rid(2)]: thread(2, { [EF.leadStatus]: 'Not Interested' }),
    [rid(3)]: thread(3, { [RA.state]: 'Needs Approval', [RA.draft]: 'An older draft' }),
    [rid(4)]: thread(4, { [EF.lastSent]: 'Last Email Sent By Dulcy' }),
    [rid(5)]: thread(5, { [EF.replyId]: '' }),
    [rid(6)]: thread(6, { [EF.latestReply]: 'Take me off your list' }),
  };
  const at = fakeAt(rows);
  const r: any = await queueDrafts(ctx(at), { rows: Object.keys(rows).map((id) => ({ id, draft: GOOD })).concat([{ id: 'recMISSINGMISSING', draft: GOOD }]) });
  assert.equal(r.data.queued, 1);
  assert.equal(r.data.skipped, 6);
  const why = Object.fromEntries(r.data.skipped_rows.map((s: any) => [s.id, s.why]));
  assert.match(why[rid(2)], /no follow-up: lead status Not Interested/);
  assert.match(why[rid(3)], /already waiting/);
  assert.match(why[rid(4)], /already replied after their last message/);
  assert.match(why[rid(5)], /no EmailBison reply id/);
  assert.match(why[rid(6)], /asked to stop/);
  assert.match(why.recMISSINGMISSING, /not found/);
  assert.match(r.data.said, /^Queued 1 for review, skipped 6 \(/);
  assert.match(r.data.said, /Nothing was sent/);
  assert.equal(rows[rid(3)][RA.draft], 'An older draft', 'a pending draft is never overwritten');

  // Follow-ups: the row where we wrote last is queued as a follow-up; the one where they wrote last is not.
  const fu = fakeAt({ [rid(7)]: thread(7, { [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.state]: 'Scheduled' }), [rid(8)]: thread(8) });
  const f: any = await queueDrafts(ctx(fu), { followup: true, rows: [{ id: rid(7), draft: GOOD }, { id: rid(8), draft: GOOD }] });
  assert.equal(f.data.queued, 1);
  assert.equal(JSON.parse(String(fu.rows[rid(7)][RA.policy])).kind, 'followup');
  assert.match(f.data.skipped_rows[0].why, /needs a reply, not a follow-up/);
});

test('the client\'s handoff setting and stop-response list skip a row; the replier being switched off does not', { skip }, async () => {
  const at = fakeAt({ [rid(1)]: thread(1) }, { 'Workspace Record ID': WS_REC, 'Reply Handoff Mode': 'All Replies', Enabled: true });
  const r: any = await queueDrafts(ctx(at), { rows: [{ id: rid(1), draft: GOOD }] });
  assert.equal(r.data.queued, 0);
  assert.match(r.data.skipped_rows[0].why, /this client answers its own replies/);
  // Echo's own drafting switched off for the client (e.g. a client that left): a person's ask still queues.
  const off = fakeAt({ [rid(1)]: thread(1) }, { 'Workspace Record ID': WS_REC, 'Reply Handoff Mode': 'Disabled', Enabled: false });
  assert.equal(((await queueDrafts(ctx(off), { rows: [{ id: rid(1), draft: GOOD }] })) as any).data.queued, 1);
  const stop = fakeAt({ [rid(2)]: thread(2) });
  const s: any = await queueDrafts(ctx(stop, { stopCheck: async () => 'p2@acme2.com is on the client\'s stop-response list (Google Sheet): no reply, no follow-up' }), { rows: [{ id: rid(2), draft: GOOD }] });
  assert.equal(s.data.queued, 0);
  assert.match(s.data.skipped_rows[0].why, /stop-response list/);
  assert.equal(stop.writes.length, 0);
});

test('at most 100 rows per call: 101 is refused before anything is read or written; 100 is fine', { skip }, async () => {
  const rows: Record<string, Record<string, unknown>> = {};
  for (let n = 1; n <= 101; n++) rows[rid(n)] = thread(n);
  const at = fakeAt(rows);
  await assert.rejects(queueDrafts(ctx(at), { rows: Object.keys(rows).map((id) => ({ id, draft: GOOD })) }), /at most 100 rows per call/);
  assert.equal(at.writes.length, 0);
  const r: any = await queueDrafts(ctx(at), { rows: Object.keys(rows).slice(0, 100).map((id) => ({ id, draft: GOOD })) });
  assert.equal(r.data.queued, 100);
  await assert.rejects(queueDrafts(ctx(at), { rows: [{ id: 'not-a-record', draft: GOOD }] }), /not an Emails row id/);
});

test('draftProblems and the placeholder guard block a draft: skipped and listed, the row untouched', { skip }, async () => {
  const at = fakeAt({ [rid(1)]: thread(1), [rid(2)]: thread(2), [rid(3)]: thread(3), [rid(4)]: thread(4) });
  const r: any = await queueDrafts(ctx(at), { rows: [
    { id: rid(1), draft: 'Just following up here. Any thoughts?' },
    { id: rid(2), draft: 'Here is the [video link for Acme 2]. Worth a look?' },
    { id: rid(3), draft: 'Grab a time: https://calendly.com/alex/15min' },
    { id: rid(4), draft: GOOD },
  ] });
  assert.equal(r.data.queued, 1);
  const why = Object.fromEntries(r.data.skipped_rows.map((s: any) => [s.id, s.why]));
  assert.match(why[rid(1)], /draft not queued: breaks Echo's reply rules: a canned follow-up phrase/);
  assert.match(why[rid(2)], /draft not queued: unfilled placeholder/);
  assert.match(why[rid(3)], /draft not queued: breaks Echo's reply rules: a booking link/);
  assert.deepEqual(at.writes.map((w) => w.id), [rid(4)]);
});

test('no text given: Echo drafts each row (the drafter), its rule-breaking or skipped drafts are not queued', { skip }, async () => {
  const at = fakeAt({ [rid(1)]: thread(1), [rid(2)]: thread(2), [rid(3)]: thread(3) });
  const asked: string[] = [];
  const drafter: Drafter = async (row, o) => {
    asked.push(`${row.id}:${o.followup}:${o.note}`);
    if (row.id === rid(1)) return { draft: GOOD, reason: 'answers the price question', times: [], slots: [], link: '' };
    if (row.id === rid(2)) return { draft: 'Circling back on this one.', reason: '', times: [], slots: [], link: '' };
    return { draft: '', reason: '', times: [], slots: [], link: '', skip: 'needs a fact only Alex has: the price' };
  };
  const r: any = await queueDrafts(ctx(at, { drafter }), { rows: [{ id: rid(1) }, { id: rid(2) }, { id: rid(3) }], note: 'mention the December slots' });
  assert.equal(asked.length, 3);
  assert.ok(asked.every((a) => a.endsWith(':false:mention the December slots')));
  assert.equal(r.data.queued, 1);
  assert.match(String(at.rows[rid(1)][RA.seanReason]), /Queued for review by Josh in HQ chat \(Echo drafted it\)/);
  const why = Object.fromEntries(r.data.skipped_rows.map((s: any) => [s.id, s.why]));
  assert.match(why[rid(2)], /canned follow-up phrase/);
  assert.match(why[rid(3)], /needs a fact only Alex has/);
  // No Anthropic key and no drafter: rows without text are skipped with why; rows with text still go.
  const at2 = fakeAt({ [rid(4)]: thread(4), [rid(5)]: thread(5) });
  const r2: any = await queueDrafts(ctx(at2), { rows: [{ id: rid(4) }, { id: rid(5), draft: GOOD }] });
  assert.equal(r2.data.queued, 1);
  assert.match(r2.data.skipped_rows[0].why, /no Anthropic key/);
});

// 2026-12-03: Echo told Josh "the other ~30 follow-up leads: I don't have their row IDs on hand, the saved notes are cut off".
// queue_drafts now finds the rows itself from the prospects' email addresses in one workspace.
test('rowsForLeads: newest row per address in that workspace; missing listed; bad input refused', async () => {
  const rows = {
    [rid(1)]: thread(1), [rid(2)]: thread(2),
    [rid(3)]: thread(1, { [EF.latestReplyAt]: '2026-12-02T15:00:00.000Z' }),
    [rid(4)]: thread(4, { [EF.workspace]: 99 }),
  };
  const at = fakeAt(rows);
  const r = await rowsForLeads(at as any, 12, ['P1@acme1.com', 'p2@acme2.com', 'p4@acme4.com', 'nobody@x.com', 'p2@acme2.com']);
  assert.deepEqual(r.rows, [rid(3), rid(2)], 'newest thread for p1; p4 is another client');
  assert.deepEqual(r.missing, ['p4@acme4.com', 'nobody@x.com']);
  await assert.rejects(rowsForLeads(at as any, undefined, ['p1@acme1.com']), /workspace/);
  await assert.rejects(rowsForLeads(at as any, 12, ["x') ,TRUE(),('"]), /not an email address/);
});

test('queue_drafts by leads + workspace: rows found and queued, unknown addresses reported as skipped', { skip }, async () => {
  const at = fakeAt({ [rid(1)]: thread(1), [rid(2)]: thread(2) });
  const r: any = await queueDrafts(ctx(at, { drafter: async () => ({ draft: GOOD, reason: 'r', times: [], slots: [], link: '' }) }), { leads: ['p1@acme1.com', 'p2@acme2.com', 'gone@x.com'], workspace: 12 });
  assert.equal(r.data.queued, 2);
  assert.deepEqual(at.writes.map((w) => w.id).sort(), [rid(1), rid(2)]);
  assert.deepEqual(r.data.skipped_rows.map((x: any) => x.why), ['no Emails row for this address in that workspace']);
  await assert.rejects(queueDrafts(ctx(at), {}), /rows .* or leads/);
  assert.match(queueDraftsGuide(), /never need ids from saved notes/);
});
