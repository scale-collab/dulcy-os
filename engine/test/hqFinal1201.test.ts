// HQ final walkthrough (Alex 2026-12-01): the Clients card over one 30-day window and its book rate (1e), notes on
// expense lines (3c), one conversation per agent and the merge of the old per-item chats (5b); with them the KPI
// line, Atlas's notes, Ledger's estimate upkeep and the Team client filter. Every figure is made up; nothing real is
// read or written (no Airtable, no sheet, no Xero).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { cardKpis, kpiCalc } from '../src/hq/clientDeals.js';
import { financesView, type Finance } from '../src/hq/finance.js';
import { checkExpenseNote, expenseNoteKey, readExpenseNotes, saveExpenseNote, prependExpenseNote } from '../src/hq/expenseNotes.js';
import { agentMessage } from '../src/hq/agentMessages.js';
import { mergeAgentThreads, mergeReport } from '../src/hq/agentThreadsMerge.js';
import { atlasNotesText, fileNotes, saveAtlasNotes, saveOwnerNotes, readNotes } from '../src/hq/clientNotes.js';
import { dropNote, inboxLine, inboxShare, ledgerEstimates, wentInactive } from '../src/hq/ledgerEstimates.js';
import { boardClients, clientsOfTask } from '../src/hq/team.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
let db: Db; let server: http.Server; let port = 0; let webDir: string;
let ownerId = 0;
const at = { async list() { return []; }, async get() { return null; }, async create() { throw new Error('no writes'); }, async update() { throw new Error('no writes'); } };
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined };
}
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; headers['content-length'] = String(Buffer.byteLength(data)); }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, headers: res.headers }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login(email: string) {
  const r = await call('POST', '/hq/api/auth/login', { body: { email, password: PW } });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqfinal1201-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_chat_threads, hq_chat_messages, hq_agent_msg_push, hq_chat_sends, hq_card_links, hq_expense_notes, hq_client_notes, hq_client_cost_shares RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Owner');
  await upsertUser(db, MEMBER, 'member', PW, 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id);
});

// ---------- 1e: the card's KPIs over one window, and the book rate ----------
test('card KPIs: every number over the last 30 days; meetings ÷ interested, over 100% shown with why (Dulcy: 4 interested, 6 meetings)', () => {
  // The bug: EmailBison's 10-day row had 0 meetings, so "0% interested to booking" sat beside "6 meetings · 30 d".
  const k = cardKpis({ sent: 3000 }, 6, 4);
  assert.equal(k.window, '30');
  assert.equal(k.bookRate, 1.5, '6 ÷ 4, the same 30 days');
  assert.equal(k.emailsPerMeeting, 500, '3,000 sent ÷ 6 meetings');
  assert.equal(k.bookRateNote, '6 meetings ÷ 4 interested (some meetings came from older interested leads)');
  const normal = cardKpis({ sent: 2000 }, 2, 10);
  assert.deepEqual([normal.bookRate, normal.emailsPerMeeting, normal.bookRateNote], [0.2, 1000, '2 meetings ÷ 10 interested']);
  const none = cardKpis(null, 3, 0);
  assert.deepEqual([none.bookRate, none.emailsPerMeeting, none.sent], [null, null, null], 'no interested lead: no rate (never 0%)');
  assert.equal(none.bookRateNote, '3 meetings, no interested lead in 30 days');
  assert.equal(cardKpis({ sent: 900 }, 0, 0).emailsPerMeeting, null, 'no meeting: no emails-per-meeting figure');
});
test('KPI line: set by hand or computed, with how it is worked out', () => {
  const self = kpiCalc({ kpiMode: 'interested', kpi: 10, kpiSource: 'client KPI (client record)' }, 0.2, null);
  assert.deepEqual([self.interested, self.interestedFrom, self.meetingsFrom], [50, 'computed', 'hand']);
  assert.equal(self.line, '10 meetings ÷ 20% book rate = 50 interested a month (computed; meetings KPI set by hand on the client record)');
  const hand = kpiCalc({ kpiMode: 'interested', kpi: 10, kpiSource: 'onboarding form' }, 0.2, 40);
  assert.deepEqual([hand.interested, hand.interestedFrom, hand.computedInterested], [40, 'hand', 50]);
  assert.match(hand.line, /^40 interested a month, set by hand \(computed would be 10 meetings ÷ 20% book rate = 50\)$/);
  const meet = kpiCalc({ kpiMode: 'meetings', kpi: 8, kpiSource: 'onboarding form' }, 0.2, null);
  assert.deepEqual([meet.line, meet.meetingsFrom], ['8 meetings a month (from the onboarding form)', 'onboarding']);
  assert.equal(kpiCalc({ kpiMode: 'meetings', kpi: null, kpiSource: 'UNKNOWN' }, 0.2, null).line, 'No meetings KPI on record: set one');
});

// ---------- 3c: notes on expense lines ----------
const sheetFin = (): Finance => ({
  sheet: {
    billing: [], cards: [], cardTotals: { statement: 0, balance: 0, minimum: 0 },
    personal: { lines: [{ name: 'Rent', amount: 2000, note: '', aside: null, row: 5 }], total: 2000, totalFrom: 'sum', asideTotal: 0, paidWith: [] } as any,
    company: { lines: [{ name: 'Framer ($600/yr) (M)', amount: 50, note: '$600/yr', aside: null, row: 20 }, { name: 'Cheap Inboxes (C)', amount: 1200, note: '', aside: null, row: 21 }], total: 1250, totalFrom: 'sum', totalRow: 23, asideTotal: 0 } as any,
  },
  xero: null, errors: [], readAt: '2026-12-01T15:00:00.000Z',
});
test('expense notes: kept in HQ by list and line name, shown on the line; the list\'s own note until one is written', { skip }, async () => {
  assert.equal(expenseNoteKey('company', 'Framer ($600/yr) (M)'), 'company:framer ($600/yr)', 'the old marks are not part of the key');
  assert.deepEqual(checkExpenseNote({ block: 'nope', name: 'x' }), { error: 'personal or company?' });
  assert.deepEqual(checkExpenseNote({ block: 'company', name: '', note: 'x' }), { error: 'which line?' });
  assert.ok('error' in checkExpenseNote({ block: 'company', name: 'Framer', note: 'x'.repeat(501) }));
  let v = financesView(sheetFin(), 0, { notes: await readExpenseNotes(db) });
  assert.deepEqual(v.companyExpenses!.lines.map((l) => [l.name, l.noteText, l.noteBy]), [['Framer ($600/yr)', '$600/yr', ''], ['Cheap Inboxes', '', '']]);
  await saveExpenseNote(db, 'company', 'Framer ($600/yr)', '$600 a year, renews 3/1', 'Owner');
  await prependExpenseNote(db, 'company', 'Cheap Inboxes', '12/19 Ledger: Acme went Inactive: −$750 a month', 'Ledger');
  await saveExpenseNote(db, 'personal', 'Rent', 'due on the 1st', 'Owner');
  v = financesView(sheetFin(), 0, { notes: await readExpenseNotes(db) });
  assert.deepEqual(v.companyExpenses!.lines.map((l) => [l.noteText, l.noteBy]), [['$600 a year, renews 3/1', 'Owner'], ['12/19 Ledger: Acme went Inactive: −$750 a month', 'Ledger']]);
  assert.equal(v.personal.expenses!.lines[0].noteText, 'due on the 1st');
  // Over HTTP: the owner writes a note; a member never does (money).
  const cookie = await login(OWNER);
  const r = await call('POST', '/hq/api/finances/expense-note', { cookie, body: { block: 'company', name: 'Cheap Inboxes', note: 'bill on the 5th' } });
  assert.deepEqual([r.status, r.body.note], [200, 'bill on the 5th']);
  assert.equal((await readExpenseNotes(db)).get('company:cheap inboxes')?.note, 'bill on the 5th');
  assert.equal((await call('POST', '/hq/api/finances/expense-note', { cookie: await login(MEMBER), body: { block: 'company', name: 'Cheap Inboxes', note: 'x' } })).status, 403);
  assert.equal((await call('POST', '/hq/api/finances/expense-note', { cookie, body: { block: 'company', name: '' } })).status, 400);
});

// ---------- 5b: one conversation per agent, and the merge of the old per-item chats ----------
test('one conversation per agent: every proactive message goes into the agent\'s main chat (no chat per email)', { skip }, async () => {
  const a = await agentMessage(db, 'Cole', 'Jane emailed about the proposal.', { kind: 'needs_you', thread: 'new', threadKey: 'gmail:t1', title: 'Jane: proposal' });
  const b = await agentMessage(db, 'Cole', 'Meeting recap: Acme call.', { kind: 'update', thread: 'new', threadKey: 'gmail:t2', title: 'Recap' });
  const c = await agentMessage(db, 'Cole', 'Nick called (missed).', { kind: 'needs_you' });
  assert.equal(new Set([a[0].threadId, b[0].threadId, c[0].threadId]).size, 1);
  const t = (await db.query(`SELECT title, inbox, watch_key FROM hq_chat_threads WHERE id=$1`, [a[0].threadId])).rows[0];
  assert.deepEqual([t.title, t.inbox, t.watch_key], ['Messages from Cole', true, null]);
  const l = await agentMessage(db, 'Ledger', 'Money update.', { kind: 'update', thread: 'new' });
  assert.notEqual(l[0].threadId, a[0].threadId, 'each agent has its own');
});
test('merge-agent-threads: per-item agent chats move into the main chat (sends and card links too) and are archived; chats the person started stay', { skip }, async () => {
  const mk = async (title: string, inbox = false) => Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title, inbox, watch_key) VALUES ($1,'Cole','user',$2,$3,$4) RETURNING id`, [ownerId, title, inbox, inbox ? null : `gmail:${title}`])).rows[0].id);
  const msg = async (thread: number, role: 'user' | 'assistant', text: string, proactive: boolean) => Number((await db.query(
    `INSERT INTO hq_chat_messages (thread_id, role, author, text, proactive, kind) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [thread, role, role === 'user' ? 'Owner' : 'Cole', text, proactive, proactive ? 'update' : null])).rows[0].id);
  const main = await mk('Messages from Cole', true);
  await msg(main, 'assistant', 'first in main', true);
  const recap = await mk('Recap'); await msg(recap, 'assistant', 'Meeting recap', true); await msg(recap, 'user', 'thanks, shorter please', false);
  const email = await mk('Jane'); await msg(email, 'assistant', 'Jane emailed', true);
  await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload) VALUES ($1,'Cole','gmail','{}')`, [email]);
  await db.query(`INSERT INTO hq_card_links (decision_rec, thread_id, agent) VALUES ('recAAAAAAAAAAAAAA',$1,'Cole'), ('recAAAAAAAAAAAAAA',$2,'Cole')`, [email, main]);
  const mine = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,'Cole','user','My question') RETURNING id`, [ownerId])).rows[0].id);
  await msg(mine, 'user', 'How is the pipeline?', false); await msg(mine, 'assistant', 'Fine.', false);

  const dry = await mergeAgentThreads(db);
  assert.deepEqual([dry.applied, dry.threads, dry.messages, dry.groups[0].mainId], [false, 2, 3, main]);
  assert.match(mergeReport(dry), /Would merge 2 chats \(3 messages\)\. Nothing changed\./);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE thread_id=$1`, [main])).rows[0].n, 1, 'a dry run moves nothing');

  const done = await mergeAgentThreads(db, { apply: true });
  assert.match(mergeReport(done), /Merged 2 chats \(3 messages\)\./);
  const inMain = (await db.query(`SELECT text FROM hq_chat_messages WHERE thread_id=$1 ORDER BY id`, [main])).rows.map((r) => r.text);
  assert.deepEqual(inMain, ['first in main', 'Meeting recap', 'thanks, shorter please', 'Jane emailed'], 'in the order they were written');
  assert.equal((await db.query(`SELECT thread_id FROM hq_chat_sends`)).rows[0].thread_id, String(main), 'the Send card came along');
  assert.deepEqual((await db.query(`SELECT thread_id FROM hq_card_links`)).rows.map((r) => Number(r.thread_id)), [main], 'one card link left');
  const arch = (await db.query(`SELECT id FROM hq_chat_threads WHERE archived_at IS NOT NULL ORDER BY id`)).rows.map((r) => Number(r.id));
  assert.deepEqual(arch, [recap, email]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE thread_id=$1`, [mine])).rows[0].n, 2, 'the chat the owner started is untouched');
  assert.equal((await mergeAgentThreads(db, { apply: true })).threads, 0, 'run twice: nothing left');

  // --archive-only: no main chat is made, nothing moves.
  const other = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,'Ledger','user','Invoice') RETURNING id`, [ownerId])).rows[0].id);
  await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, proactive) VALUES ($1,'assistant','Ledger','New invoice',true)`, [other]);
  const ar = await mergeAgentThreads(db, { apply: true, archiveOnly: true, agent: 'Ledger' });
  assert.equal(ar.threads, 1);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE thread_id=$1`, [other])).rows[0].n, 1);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_threads WHERE agent='Ledger' AND inbox`)).rows[0].n, 0);
});

// ---------- Atlas's notes ----------
test("Atlas's notes: what to know from the client file (never money), the health read and agents' notes; the owner's text stays", { skip }, async () => {
  const file = [
    '# Client: Acme', '- Monthly fee: $2,000 recurring. [AGR, 2026-10-06]', '- Chris wants to confirm no-go domains before anything is sent. [SL, 2026-10-09]',
    '- Very particular about the tone of the emails: never pushy. [MTG, 2026-10-07]', '- Founded in 1990.', '- Source keys used below:',
  ].join('\n');
  assert.deepEqual(fileNotes(file), ['Chris wants to confirm no-go domains before anything is sent.', 'Very particular about the tone of the emails: never pushy.']);
  const text = atlasNotesText({ file, insight: { problem: 'Fewer meetings.', decision: 'Atlas: change the angle.' }, healthReasons: 'Late invoice $500', taskNotes: [{ agent: 'Scout', title: 'Build list', note: 'Waiting on the client for exclusions' }], calls: { calls: 3, qualified: 2, unqualified: 1, noShow: 0 }, selfReply: true });
  assert.doesNotMatch(text, /\$/, 'no money in Atlas\'s text');
  assert.match(text, /^- Chris wants to confirm/);
  assert.match(text, /- The client answers its own replies/);
  assert.match(text, /- Health now: Fewer meetings\. Atlas: change the angle\./);
  assert.match(text, /- Scout \(Build list\): Waiting on the client for exclusions/);
  await saveAtlasNotes(db, 'acme', '- one', new Date('2026-12-01T10:00:00Z'));
  assert.deepEqual([(await readNotes(db, 'acme')).text, (await readNotes(db, 'acme')).source], ['- one', 'atlas']);
  await saveOwnerNotes(db, 'acme', 'Call before any change.', 'Owner');
  await saveAtlasNotes(db, 'acme', '- two', new Date('2026-12-02T10:00:00Z'));
  const n = await readNotes(db, 'acme');
  assert.deepEqual([n.text, n.source, n.atlasText], ['Call before any change.', 'owner', '- two'], "Atlas's new read is kept beside the owner's text");
  assert.deepEqual([(await saveOwnerNotes(db, 'acme', '', 'Owner')).text], ['- two'], "empty = back to Atlas's notes");
});

// ---------- Ledger keeps the estimates current ----------
test('Ledger estimates: a client gone Inactive comes off the inbox estimate once, with a note; the first look only records', { skip }, async () => {
  assert.equal(inboxShare(300), 750, '300 inboxes × $2.50 = $750 a month');
  const kept = [{ key: 'twm', name: 'Twenty West Media', active: true, inboxes: 300, monthly: 750, applied: false }, { key: 'acme', name: 'Acme', active: true, inboxes: 40, monthly: 100, applied: false }];
  assert.deepEqual(wentInactive(kept, [{ key: 'twm', name: 'Twenty West Media', active: false, inboxes: 0 }, { key: 'acme', name: 'Acme', active: true, inboxes: 40 }]), [{ key: 'twm', name: 'Twenty West Media', inboxes: 300, monthly: 750 }]);
  assert.deepEqual(wentInactive([{ ...kept[0], applied: true }], [{ key: 'twm', name: 'Twenty West Media', active: false, inboxes: 0 }]), [], 'once only');
  assert.equal(inboxLine([{ name: 'Framer', amount: 50, note: '', aside: null, row: 3 }, { name: 'Cheap Inboxes (C)', amount: 1200, note: '', aside: null, row: 4 }])?.row, 4);
  assert.equal(dropNote({ key: 'twm', name: 'Twenty West Media', inboxes: 300, monthly: 750 }, { name: 'Cheap Inboxes (C)', from: 1200, to: 450 }, '2026-12-19'),
    '12/19 Ledger: Twenty West Media went Inactive: −$750 a month (300 inboxes × $2.50); Cheap Inboxes $1,200 → $450.');
  let rows = [{ key: 'twm', name: 'Twenty West Media', active: true, inboxes: 300 }];
  const deps = { clients: async () => rows, sheets: null };
  const first = await ledgerEstimates(db, deps, new Date('2026-12-18T15:00:00Z'));
  assert.deepEqual([first.first, first.drops, first.messages], [true, 0, 0], 'the first look only records');
  rows = [{ key: 'twm', name: 'Twenty West Media', active: false, inboxes: 300 }];
  const r = await ledgerEstimates(db, deps, new Date('2026-12-19T15:00:00Z'));
  assert.deepEqual([r.drops, r.changed, r.messages], [1, 0, 1]);
  const m = (await db.query(`SELECT m.text, t.agent FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id`)).rows[0];
  assert.equal(m.agent, 'Ledger');
  assert.match(m.text, /Twenty West Media went Inactive: their inbox share is \$750 a month \(300 inboxes\)\. I did not change the estimate: the cost list cannot be written from this server/);
  assert.equal((await ledgerEstimates(db, deps, new Date('2026-12-19T16:00:00Z'))).drops, 0, 'told once');
});

// ---------- Team: the client filter lists the Active clients ----------
test('team client filter: the Active clients only; a task text matches its client, a merged name counts for both, an old client for none', () => {
  const list = boardClients([
    { name: 'MJJ Brilliant', names: ['MJJ Brilliant', 'Brilliant Jewelers'] }, { name: 'The Marketing Cartel', names: ['The Marketing Cartel'] },
    { name: 'Human Marketing', names: ['Human Marketing'] }, { name: 'Dulcy', names: ['Dulcy (Internal)'] },
  ]);
  assert.deepEqual(clientsOfTask('Brilliant Jewelers Marketing Cartel', list), ['MJJ Brilliant', 'The Marketing Cartel']);
  assert.deepEqual(clientsOfTask('Marketing Cartel', list), ['The Marketing Cartel']);
  assert.deepEqual(clientsOfTask('Fivenson', list), [], 'an old client is not offered');
  assert.deepEqual(clientsOfTask('LuckyDiem', list), []);
  assert.deepEqual(clientsOfTask('Dulcy', list), ['Dulcy']);
  assert.deepEqual(clientsOfTask('Human Marketing (Internal)', list), ['Human Marketing']);
});
