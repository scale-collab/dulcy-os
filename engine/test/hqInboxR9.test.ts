// HQ round 9 Inbox (Alex 2026-11-29): the 4th priority group says what it is (no bare "Other"), and Echo learns from
// people's changes: an edit sent from HQ Inbox and a rewrite note are kept per client (echo_lessons) and Echo's drafting
// prompt for that client carries the newest few; the Reply Learning examples are read newest first. Nothing new sends.
// Fake data only.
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
import { EMAILS, EF, RA, REPLY_LEARNING } from '../src/agents/emailsFields.js';
import { WORKSPACES, _resetInboxCache, toRow } from '../src/hq/inbox.js';
import { priorityLabelOf } from '../src/hq/inboxSummary.js';
import { LESSONS_IN_PROMPT, lessonsBlock, recentLessons, recordLesson, type Lesson } from '../src/agents/echoLessons.js';
import { newestFirst, realExamples } from '../src/agents/sean.js';
import { _resetClientCache } from '../src/hq/tasks.js';
import { _resetClientsCache } from '../src/hq/clients.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const HQ_HOST = 'hq.test.local';
const PW = 'correct horse battery staple';
const WS = 'recWSACME00000001', WS2 = 'recWSOTHER0000001';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: { table: string; id: string; fields: Record<string, unknown> }[];
let formulas: string[];
const at = {
  async list(table: string, formula = '') { formulas.push(formula); return Object.entries(tables[table] ?? {}).map(([id, fields]) => ({ id, fields: { ...fields }, ...(fields._created ? { createdTime: String(fields._created) } : {}) })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recNEW${String(Object.keys(tables[table] ?? {}).length).padStart(11, '0')}`; (tables[table] ??= {})[id] = { ...fields }; writes.push({ table, id, fields }); return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign(((tables[table] ??= {})[id] ??= {}), fields); writes.push({ table, id, fields }); },
};
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    if (method !== 'GET') headers.origin = `https://${host}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* html */ } resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login(email = 'alex@dulcy.io') {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
    req.on('error', reject); req.write(JSON.stringify({ email, password: PW })); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=') && c.length > 18) ?? '';
}

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  tables = {}; writes = []; formulas = []; _resetClientCache(); _resetClientsCache(); _resetInboxCache();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_agent_tasks, hq_settings_log, hq_draft_events, echo_lessons, sean_drafts, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});

const H = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
const DRAFT = 'Hi Pat,\n\nIt depends on volume. Tue 2pm or Wed 10am ET for 15 minutes?';
const thread = (over: Record<string, unknown> = {}) => ({
  [EF.leadName]: 'Pat Prospect', [EF.leadEmail]: 'pat@buyer-example.com', [EF.company]: 'Buyer Example Co', [EF.subject]: 'Leads', [EF.latestReply]: 'What does it cost?',
  [EF.latestReplyAt]: H(2), [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadStatus]: 'Interested', [EF.workspace]: '1', [EF.replyUuid]: 'uuid-1', [EF.campaign]: '[Acme] Roofers',
  [RA.state]: 'Needs Approval', [RA.intent]: 'Info Request', [RA.draft]: DRAFT, [RA.humanAction]: 'None', [RA.clients]: [WS],
  [RA.policy]: JSON.stringify({ agent: 'sean', they_said: 'Asked what it costs', confidence: 72 }),
  ...over,
});
function seed() {
  tables[WORKSPACES] = { [WS]: { ID: '1', Name: 'Acme Roofing', Status: 'Active' } };
  tables[EMAILS] = {
    recTHREADL0000001: thread(),
    recTHREADL0000002: thread({ [EF.leadName]: 'Mia Meeting', [RA.intent]: 'Meeting Request' }),
    recTHREADL0000003: thread({ [EF.leadName]: 'Ola Other', [RA.intent]: 'Info Request' }),
  };
}

// ---------- pure ----------
test('the 4th group says what it is: follow-up N due, out of office, new reply (never a bare "Other")', () => {
  // Alex 2026-12-01 (final walkthrough): the tag is the reply type again; the five classifications stay in the replier settings.
  assert.equal(priorityLabelOf({ priority: 1, intent: 'Interested', kind: 'reply' }), 'Interested');
  assert.equal(priorityLabelOf({ priority: 3, intent: 'Cost Objection', kind: 'reply' }), 'Cost objection');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Interested', kind: 'followup', followup: 2 }), 'Follow-up 2 due');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Out of Office', kind: 'reply' }), 'Out of office');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Check Back Later', kind: 'reply' }), 'Follow up later');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Other', kind: 'reply' }), 'New reply');
  assert.equal(priorityLabelOf({ priority: 4, intent: '', kind: 'reply' }), 'New reply');
  const names = { rec: new Map([[WS, 'Acme Roofing']]), bison: new Map<string, string>(), active: new Set(['acmeroofing']) };
  const fu = toRow({ id: 'recTHREADL0000009', fields: thread({ [RA.policy]: JSON.stringify({ kind: 'followup', followupNumber: 3, followupType: 'No Response' }), [EF.lastSent]: 'Last Email Sent By Dulcy' }) } as any, names)!;
  assert.deepEqual([fu.priority, fu.priorityLabel], [4, 'Follow-up 3 due']);
  const ooo = toRow({ id: 'recTHREADL0000008', fields: thread({ [RA.intent]: 'Out of Office' }) } as any, names)!;
  assert.equal(ooo.priorityLabel, 'Out of office', 'the reply type (Alex 2026-12-01: the five classifications stay in the replier settings)');
});

test('lessons block: newest first as given, edits and rewrite notes, Reply Learning threads not repeated', () => {
  const l = (o: Partial<Lesson>): Lesson => ({ kind: 'edit', rec: 'recTHREADL0000001', echoDraft: 'Echo draft', finalText: 'Sent text', note: '', by: 'Josh', at: H(1), ...o });
  assert.equal(lessonsBlock([]), '');
  const b = lessonsBlock([l({ kind: 'rewrite', rec: 'recTHREADL0000002', note: 'offer Tuesday', echoDraft: 'Old' }), l({ by: 'Alex', echoDraft: 'Long draft', finalText: 'Short one' })]);
  assert.match(b, /^# What people changed in your drafts for this client lately \(newest first\)/);
  assert.match(b, /Never copy another thread's facts/);
  assert.ok(b.indexOf('Josh asked you to rewrite a draft') < b.indexOf('Alex edited your draft before sending'), 'the order given (newest first)');
  assert.match(b, /Their note: "offer Tuesday"\nThe draft they wanted changed: Old/);
  assert.match(b, /Your draft: Long draft\nWhat went out: Short one/);
  assert.equal(lessonsBlock([l({})], new Set(['recTHREADL0000001'])), '', 'already shown as a Reply Learning example');
  assert.match(lessonsBlock([l({ kind: 'rewrite', note: 'shorter' })], new Set(['recTHREADL0000001'])), /shorter/, 'a rewrite note is still shown');
  // Airtable rows: newest first by created time; rows with no time keep their order, last.
  const rows = [{ id: 'a', createdTime: '2026-11-01T00:00:00.000Z' }, { id: 'b' }, { id: 'c', createdTime: '2026-11-20T00:00:00.000Z' }, { id: 'd' }];
  assert.deepEqual(newestFirst(rows).map((r) => r.id), ['c', 'a', 'b', 'd']);
});

// ---------- database ----------
test('recordLesson keeps real changes only; recentLessons is per client, newest first, bounded', { skip }, async () => {
  assert.equal(await recordLesson(db, { wsRec: '', rec: 'recTHREADL0000001', kind: 'edit', echoDraft: 'a', finalText: 'b' }), false, 'no client');
  assert.equal(await recordLesson(db, { wsRec: WS, rec: 'nope', kind: 'edit', echoDraft: 'a', finalText: 'b' }), false, 'not a thread');
  assert.equal(await recordLesson(db, { wsRec: WS, rec: 'recTHREADL0000001', kind: 'edit', echoDraft: 'Same\r\n', finalText: 'Same' }), false, 'nothing changed');
  assert.equal(await recordLesson(db, { wsRec: WS, rec: 'recTHREADL0000001', kind: 'rewrite', echoDraft: 'a', note: '  ' }), false, 'no note');
  for (let i = 1; i <= LESSONS_IN_PROMPT + 2; i++) assert.equal(await recordLesson(db, { wsRec: WS, rec: 'recTHREADL0000001', kind: 'rewrite', note: `ask ${i}`, by: 'Josh' }), true);
  await recordLesson(db, { wsRec: WS2, rec: 'recTHREADL0000002', kind: 'rewrite', note: 'other client', by: 'Alex' });
  const got = await recentLessons(db, WS);
  assert.equal(got.length, LESSONS_IN_PROMPT);
  assert.deepEqual(got.slice(0, 2).map((x) => x.note), [`ask ${LESSONS_IN_PROMPT + 2}`, `ask ${LESSONS_IN_PROMPT + 1}`], 'newest first');
  assert.ok(got.every((x) => x.note !== 'other client'), 'never another client\'s');
  assert.deepEqual((await recentLessons(db, WS2)).map((x) => x.note), ['other client']);
});

// ---------- HQ routes → Echo's prompt ----------
test('edit-send and rewrite note in HQ Inbox become lessons; Echo\'s prompt for that client carries them; nothing new sends', { skip }, async () => {
  seed();
  const josh = await login('josh@dulcy.io');
  // A plain Send is not a lesson (nothing changed).
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADL0000002', { body: { verdict: 'approve' }, cookie: josh })).status, 200);
  // Josh edits Echo's draft and sends: the Emails buttons are pressed as before (the engine sender sends), and a lesson is kept.
  const edited = 'Hi Pat, it depends on volume. Tue 2pm?';
  const ok = await call('POST', '/hq/api/inbox/recTHREADL0000001', { body: { verdict: 'edited', text: edited }, cookie: josh });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(tables[EMAILS].recTHREADL0000001[RA.humanAction], 'Send Edited Reply');
  // Josh asks Echo to rewrite another draft with a note: Echo's own drafting job (dry run), and a lesson.
  const rw = await call('POST', '/hq/api/inbox/recTHREADL0000003/rewrite', { body: { ask: 'mention the free list first' }, cookie: josh });
  assert.equal(rw.status, 200, JSON.stringify(rw.body));
  const rows = (await db.query(`SELECT ws_rec, email_record, kind, echo_draft, final_text, note, by_name FROM echo_lessons ORDER BY id`)).rows;
  assert.deepEqual(rows, [
    { ws_rec: WS, email_record: 'recTHREADL0000001', kind: 'edit', echo_draft: DRAFT, final_text: edited, note: '', by_name: 'Josh' },
    { ws_rec: WS, email_record: 'recTHREADL0000003', kind: 'rewrite', echo_draft: DRAFT, final_text: '', note: 'mention the free list first', by_name: 'Josh' },
  ]);
  // No new send path: only the Emails buttons were pressed (two sends asked for, one rewrite queued, no other writes).
  assert.deepEqual(writes.filter((w) => w.table === EMAILS).map((w) => [w.id, w.fields[RA.humanAction]]), [['recTHREADL0000002', 'Approve Draft'], ['recTHREADL0000001', 'Send Edited Reply']]);
  assert.equal(writes.filter((w) => w.table !== EMAILS).length, 0);

  // Echo drafts for this client next: the prompt block has the Reply Learning rows newest first, then the lessons.
  tables[REPLY_LEARNING] = {
    recLEARN000000001: { 'Prospect Message': 'Old question', 'Approved Reply': 'Old answer', 'AI Draft': 'Old answer', 'Email Record ID': 'recOLD0000000001A', _created: '2026-09-01T10:00:00.000Z' },
    recLEARN000000002: { 'Prospect Message': 'What does it cost?', 'Approved Reply': edited, 'AI Draft': DRAFT, 'Email Record ID': 'recTHREADL0000001', _created: H(0.5) },
  };
  const block = await realExamples(at as any, 1, WS, db);
  assert.match(formulas.find((f) => /Review Status/.test(f)) ?? '', /CREATED_TIME\(\)/, 'only recent rows are read');
  assert.ok(block.indexOf(`Sent: ${edited}`) < block.indexOf('Sent: Old answer'), 'the newest approved reply comes first');
  assert.match(block, /# What people changed in your drafts for this client lately/);
  assert.match(block, /Josh asked you to rewrite a draft\nTheir note: "mention the free list first"/);
  assert.equal(block.match(/Josh edited your draft before sending/g), null, 'the edit is already a Reply Learning example: not shown twice');
  // Without the Reply Learning row (sender not on yet), the edit itself is the example.
  tables[REPLY_LEARNING] = {};
  const block2 = await realExamples(at as any, 1, WS, db);
  assert.match(block2, /Josh edited your draft before sending\nYour draft: Hi Pat,\n\nIt depends on volume\. Tue 2pm or Wed 10am ET for 15 minutes\?\nWhat went out: Hi Pat, it depends on volume\. Tue 2pm\?/);
  // Another client never sees them; no db = the old behaviour.
  assert.doesNotMatch(await realExamples(at as any, 2, WS2, db), /mention the free list/);
  assert.doesNotMatch(await realExamples(at as any, 1, WS), /What people changed/);
});
