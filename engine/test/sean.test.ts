// Echo: waiting replies → Claude draft → Decision rows (reply / ask Alex / skip), each reply once.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { EMAILS, EF, RA, SETTINGS, REPLY_LEARNING, waitingFormula } from '../src/agents/emailsFields.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { clientFileFor } from '../src/agents/knowledge.js';
import { freeSlots, rememberOffered, pickTwo } from '../src/agents/calendar.js';
import { parsePlan, dueAfter, armFields, allSteps, DEFAULT_PLAN, dueFormula } from '../src/agents/followups.js';
import { redoKey, redoTitle } from '../src/agents/redo.js';
import { upsertAgentTask } from '../src/hq/agentTasks.js';
import { catchUpEveryMin, echoProblems, hasDraftFor, isTransient } from '../src/agents/echoCatchUp.js';
import { toRow, withEchoNotes } from '../src/hq/inbox.js';
import { ACTIVITY, AF } from '../src/activity.js';
import { recordLesson } from '../src/agents/echoLessons.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let db: Db;
let atServer: http.Server, claudeServer: http.Server, atUrl = '', claudeUrl = '';
let emails: Record<string, Record<string, unknown>>, decisions: Record<string, Record<string, unknown>>, booked: Record<string, unknown>[], settings: Record<string, unknown>[], formulas: string[];
let claudeAnswers: Record<string, unknown>[], claudeCalls: any[];
let due: Record<string, Record<string, unknown>>;
let failPatch = new Set<string>();
let posted: { table: string; fields: Record<string, unknown> }[] = [];

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    airtableApiKey: 'at', airtableBaseUrl: atUrl, anthropicApiKey: 'sk-test', anthropicBaseUrl: claudeUrl, knowledgeDir: REPO,
    dryRun: false, liveStages: ['sean.draft'], ...over };
}
async function run(conf: Config, kind = 'sean.draft') {
  const q = await enqueue(db, { kind, recordId: 'sean', input: {}, dryRun: conf.dryRun && !conf.liveStages.includes('sean.draft'), maxAttempts: 3, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
const thread = (over: Record<string, unknown> = {}) => ({
  [EF.leadName]: 'Jane Doe', [EF.company]: 'Acme', [EF.subject]: 'Re: idea', [EF.workspace]: '66', [EF.replyId]: '555',
  [EF.latestReplyAt]: '2026-11-24T15:00:00.000Z', [EF.latestReply]: 'Sounds interesting, what would this cost?', [EF.history]: 'Us: hi\nJane: Sounds interesting', [EF.replyUuid]: 'uuid-1', [RA.clients]: ['recynyHPighsOPpjd'], ...over,
});

before(async () => {
  atServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const table = u.pathname.split('/')[3];
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      const formula = u.searchParams.get('filterByFormula') ?? ''; formulas.push(formula);
      const one = /^RECORD_ID\(\)='(rec\w+)'$/.exec(formula);
      if (table === EMAILS && one) return res.end(JSON.stringify({ records: (emails[one[1]] ?? due[one[1]]) ? [{ id: one[1], fields: emails[one[1]] ?? due[one[1]] }] : [] }));
      if (table === EMAILS && /Dulcy Reply Agent Due At/.test(formula)) return res.end(JSON.stringify({ records: Object.entries(due).filter(([, f]) => f[RA.state] === 'Scheduled' && f[RA.dueAt]).map(([id, fields]) => ({ id, fields })) }));
      if (table === EMAILS && /Last Email Sent By Prospect/.test(formula)) return res.end(JSON.stringify({ records: Object.entries(emails).map(([id, fields]) => ({ id, fields })) }));
      if (table === EMAILS) return res.end(JSON.stringify({ records: booked.map((fields, i) => ({ id: `recBooked${i}`, fields })) }));
      if (table === SETTINGS) return res.end(JSON.stringify({ records: settings.map((fields, i) => ({ id: `recSet${i}`, fields })) }));
      if (table === REPLY_LEARNING) return res.end(JSON.stringify({ records: [] }));
      return res.end(JSON.stringify({ records: [] }));
    }
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body);
      // A row Airtable refuses to update (Echo catch-up tests): 422, like a bad field value.
      if (req.method === 'PATCH' && b.records.some((r: any) => failPatch.has(r.id))) { res.statusCode = 422; return res.end(JSON.stringify({ error: { type: 'INVALID_VALUE_FOR_COLUMN', message: 'Field cannot accept the provided value' } })); }
      if (req.method === 'POST' && table !== DECISIONS) { posted.push({ table, fields: b.records[0]?.fields ?? {} }); return res.end(JSON.stringify({ records: b.records.map((r: any, i: number) => ({ id: `recPost${String(posted.length + i).padStart(10, '0')}`, fields: r.fields })) })); }
      const out = b.records.map((r: any) => {
        if (req.method === 'PATCH') { Object.assign((due[r.id] ? due : emails)[r.id] ??= {}, r.fields); return r; }
        const id = `recDec${String(Object.keys(decisions).length).padStart(11, '0')}`; decisions[id] = r.fields; return { id, fields: r.fields };
      });
      res.end(JSON.stringify({ records: out }));
    });
  });
  claudeServer = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      claudeCalls.push({ headers: req.headers, body: JSON.parse(body) });
      const answer = claudeAnswers.shift() ?? { action: 'skip', intent: 'Other', reason: 'none', they_said: '', draft: '', question_for_alex: '' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(answer) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 10, output_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => atServer.listen(0, r)); await new Promise<void>((r) => claudeServer.listen(0, r));
  atUrl = `http://127.0.0.1:${(atServer.address() as any).port}`; claudeUrl = `http://127.0.0.1:${(claudeServer.address() as any).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { atServer.close(); claudeServer.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  emails = {}; due = {}; decisions = {}; claudeAnswers = []; claudeCalls = []; booked = []; formulas = []; settings = [{ 'Enabled': true, 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  failPatch = new Set(); posted = [];
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, sean_drafts, offered_slots, echo_draft_failures RESTART IDENTITY CASCADE');
});

test('client file found by workspace ID; formula keeps client-handled and closed threads out', () => {
  assert.match(clientFileFor(REPO, 66)!.name, /^Twenty West/i);
  assert.equal(clientFileFor(REPO, 2)!.name, 'Dulcy');
  assert.match(clientFileFor(REPO, 2)!.name, /Dulcy/i);
  assert.equal(clientFileFor(REPO, 999), null);
  const f = waitingFormula(14);
  assert.match(f, /NOT\(\{Client Handling\}\)/);
  assert.match(f, /\{Reply Ownership\}!='Handoff'/);
  assert.match(f, /'Booked Meeting'/);
});

test('reply → Send Reply decision; ask_alex → no action; skip → nothing; each reply drafted once', { skip }, async () => {
  emails.recA = thread();
  emails.recB = thread({ [EF.leadName]: 'Bob', [EF.replyId]: '556' });
  emails.recC = thread({ [EF.leadName]: 'Cy', [EF.latestReply]: 'Out of office until Monday' });
  claudeAnswers = [
    { action: 'reply', intent: 'Interested', reason: 'asked about fit', they_said: 'Wants to know more', draft: 'Hi Jane, happy to walk you through it. Does Tue 2pm ET work?', question_for_alex: '' },
    { action: 'ask_alex', intent: 'Cost Objection', reason: 'price not approved', they_said: 'Asked the price', draft: 'Hi Bob, [GAP: price]', question_for_alex: 'What price can we quote?' },
    { action: 'skip', intent: 'Out of Office', reason: 'out of office', they_said: 'OOO', draft: '', question_for_alex: '' },
  ];
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 3);
  const req = claudeCalls[0].body;
  assert.equal(req.model, 'claude-sonnet-5-5'); // Echo on the everyday model (ECHO_MODEL, Alex 2026-12-04)
  assert.equal(req.fallbacks, 'default');
  assert.ok(req.system[0].cache_control, 'shared instructions are cached');
  assert.doesNotMatch(req.system[0].text, /You are Echo/, 'the shared library is the same for first replies and follow-ups');
  assert.match(req.system[0].text, /Objection/i, 'objection handling is kept');
  assert.doesNotMatch(req.system[0].text, /Google Drive SOPs|Course outline/, 'call-only course parts and old Drive notes are left out');
  assert.match(req.system[1].text, /You are Echo/);
  assert.match(req.system[2].text, /Client file: .*Twenty West/i);
  assert.match(req.messages[0].content, /Sounds interesting/);

  // Drafts land on the reply rows (Reply Queue) ...
  assert.equal(emails.recA[RA.state], 'Needs Approval');
  assert.equal(emails.recA[RA.draft], 'Hi Jane, happy to walk you through it. Does Tue 2pm ET work?');
  assert.equal(emails.recA[RA.intent], 'Interested');
  assert.equal(emails.recA[RA.humanAction], 'None');
  assert.equal(emails.recA[RA.eventId], 'bison:recynyHPighsOPpjd:555');
  assert.equal(emails.recA[RA.seanReason], 'asked about fit');
  assert.equal(emails.recB[RA.seanInput], 'What price can we quote?');
  // Out of office (Alex 2026-12-01): no reply; one follow-up is scheduled for after they are back.
  assert.equal(emails.recC[RA.state], 'Scheduled');
  assert.equal(emails.recC[RA.followupType], 'Out of Office');
  assert.equal(emails.recC[RA.draft], '');
  // ... and in Slack: ✅ presses the same Approve.
  const ds = Object.values(decisions);
  assert.equal(ds.length, 2);
  const send = ds.find((d) => d[DF.action] === 'Approve Reply')!;
  assert.equal(send[DF.agent], 'Echo');
  assert.equal(send[DF.emailsRecord], 'recA');
  const ask = ds.find((d) => d[DF.action] === 'None')!;
  assert.match(String(ask[DF.title]), /Need your input/);
  assert.match(String(ask[DF.checked]), /What price/);
  // No live calendar: the client's saved booking link is offered.
  assert.match(claudeCalls[0].body.system.at(-1).text, /calendly\.com\/client\/intro/);

  const again = await run(cfg());
  assert.equal(again.job.status, 'succeeded');
  assert.equal(claudeCalls.length, 3, 'nothing drafted twice');
  assert.match(String(again.job.result.message), /none new/);

  // The prospect writes again → a new draft for that thread.
  emails.recA[EF.latestReplyAt] = '2026-11-24T18:00:00.000Z';
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'r', they_said: 's', draft: 'Hi Jane again', question_for_alex: '' }];
  await run(cfg());
  assert.equal(claudeCalls.length, 4);
});

test('Echo learns from HQ changes: this client\'s rewrite notes and edits reach the drafting prompt (round 9)', { skip }, async () => {
  await db.query('TRUNCATE echo_lessons RESTART IDENTITY');
  await recordLesson(db, { wsRec: 'recynyHPighsOPpjd', rec: 'recPASTTHREAD0001', kind: 'rewrite', note: 'always lead with the free list', by: 'Josh' });
  await recordLesson(db, { wsRec: 'recynyHPighsOPpjd', rec: 'recPASTTHREAD0002', kind: 'edit', echoDraft: 'Hey Jane, would love to chat sometime!', finalText: 'Hi Jane, Tue 2pm or Wed 11am ET?', by: 'Alex' });
  await recordLesson(db, { wsRec: 'recOTHERCLIENT001', rec: 'recPASTTHREAD0003', kind: 'rewrite', note: 'another client note', by: 'Alex' });
  emails.recA = thread();
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'asked about fit', they_said: 'Wants to know more', draft: 'Hi Jane, does Tue 2pm ET work?', question_for_alex: '' }];
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const client = claudeCalls[0].body.system[2].text;
  assert.match(client, /What people changed in your drafts for this client lately/);
  assert.ok(client.indexOf('Alex edited your draft') < client.indexOf('Josh asked you to rewrite'), 'newest first');
  assert.match(client, /What went out: Hi Jane, Tue 2pm or Wed 11am ET\?/);
  assert.match(client, /always lead with the free list/);
  assert.doesNotMatch(client, /another client note/);
  assert.ok(formulas.some((f) => /Review Status/.test(f) && /CREATED_TIME\(\)/.test(f)), 'approved replies are read from the recent ones');
  await db.query('TRUNCATE echo_lessons RESTART IDENTITY');
});

test('reply with no EmailBison reply ID becomes "need your input" (cannot be sent)', { skip }, async () => {
  emails.recA = thread({ [EF.replyId]: '' });
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'r', they_said: 's', draft: 'Hi', question_for_alex: '' }];
  await run(cfg());
  assert.equal(Object.values(decisions)[0][DF.action], 'None');
  assert.match(String(emails.recA[RA.seanInput]), /No EmailBison reply ID/);
});

test('a draft with a placeholder is never a plain reply: it becomes "need your input" (Alex 2026-11-27)', { skip }, async () => {
  emails.recA = thread();
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'sent the video', they_said: 's', draft: 'Hi Jane, here it is: [video link for Artisan Luxe Beauty]', question_for_alex: '', confidence: 99 }];
  await run(cfg());
  const d = Object.values(decisions)[0];
  assert.equal(d[DF.action], 'None', 'no Approve Reply card: nothing can be sent from it as is');
  assert.match(String(d[DF.title]), /Need your input/);
  assert.match(String(emails.recA[RA.seanInput]), /\[video link for Artisan Luxe Beauty\]/);
  assert.match(String(emails.recA[RA.seanReason]), /placeholder/);
  assert.equal(emails.recA[RA.humanAction], 'None', 'never auto-sent');
  assert.match(claudeCalls[0].body.system[1].text, /Never write a placeholder/);
});

test('dry run (not in LIVE_STAGES): Claude not called, no decisions', { skip }, async () => {
  emails.recA = thread();
  const j = await run(cfg({ dryRun: true, liveStages: [] }));
  assert.equal(j.job.status, 'succeeded');
  assert.equal(claudeCalls.length, 0);
  assert.equal(Object.keys(decisions).length, 0);
  assert.equal(emails.recA[RA.state], undefined, 'dry run writes nothing to the row');
});

test('two offered times are a real choice: another day, or at least 2 hours apart', async () => {
  const { twoTimes } = await import('../src/agents/calendar.js');
  const sameDay = ['2026-11-25T21:00:00Z', '2026-11-25T21:05:00Z', '2026-11-25T21:30:00Z', '2026-11-25T23:30:00Z'];
  const t = twoTimes(sameDay, 'America/New_York');
  assert.equal(t.length, 2);
  assert.match(t[0], /4:00/); assert.match(t[1], /6:30/);
  assert.match(twoTimes(['2026-11-25T21:00:00Z', '2026-11-25T21:05:00Z', '2026-11-26T15:00:00Z'], 'America/New_York')[1], /Thu/);
  assert.equal(twoTimes(['2026-11-25T21:00:00Z', '2026-11-25T21:05:00Z'], 'America/New_York').length, 1, 'no fake second time');
});

test('follow-up plan: client steps, then close the loop; due dates skip weekends', () => {
  const p = parsePlan(JSON.stringify({ enabled: true, skipWeekends: true, steps: [{ delay: 1, unit: 'days', message: 'answer the open point' }, { delay: 2, unit: 'days', message: 'one new insight' }] }));
  assert.deepEqual(p.steps.map((s) => s.delayDays), [1, 2]);
  assert.equal(allSteps(p).length, 3, 'two plan steps + the close-the-loop note');
  assert.equal(parsePlan('').steps.length, DEFAULT_PLAN.steps.length, 'no plan saved → default plan');
  assert.equal(parsePlan('{"enabled":false}').enabled, false);
  // Friday + 1 business day = Monday 15:00 UTC.
  assert.equal(dueAfter(new Date('2026-11-27T20:00:00Z'), 1, true), '2026-11-30T15:00:00.000Z');
  assert.equal(dueAfter(new Date('2026-11-27T20:00:00Z'), 1, false), '2026-11-28T15:00:00.000Z');
  const now = new Date('2026-11-24T22:00:00Z');
  assert.equal(armFields(p, 0, now, true)[RA.state], 'Scheduled');
  assert.equal(armFields(p, 0, now, true)[RA.dueAt], '2026-11-25T15:00:00.000Z');
  assert.equal(armFields(p, 2, now, true)[RA.state], 'Scheduled', 'close-the-loop note still to come');
  assert.equal(armFields(p, 3, now, true)[RA.state], 'Thread Complete');
  assert.equal(armFields(p, 0, now, false)[RA.state], 'Sent', 'not interested → no follow-ups');
  assert.match(dueFormula(), /NOT\(\{Client Handling\}\)/);
  assert.match(dueFormula(), /'Not Interested'/);
});

test('due follow-ups: drafted onto the row + Slack; prospect answered → not a follow-up; plan done → thread complete', { skip }, async () => {
  const base = thread({ [RA.state]: 'Scheduled', [RA.dueAt]: '2026-11-24T15:00:00.000Z', [RA.followupType]: 'No Response', [EF.lastSent]: 'Last Email Sent By Dulcy', [EF.leadStatus]: 'Interested' });
  due.recF = { ...base };
  due.recG = { ...base, [EF.leadName]: 'Gus', [EF.lastSent]: 'Last Email Sent By Prospect' };
  due.recH = { ...base, [EF.leadName]: 'Hal', [RA.policy]: JSON.stringify({ agent: 'sean', seanFollowupsSent: 4 }) };
  due.recO = { ...base, [EF.leadName]: 'Ola', [RA.followupType]: 'Out of Office', [EF.lastSent]: 'Last Email Sent By Prospect' };
  claudeAnswers = [
    { action: 'reply', intent: 'Interested', reason: 'she asked about cost and never got times', they_said: 'Asked what it costs', draft: 'Hi Jane, the notes are ready. Worth 15 minutes Tue?', question_for_alex: '' },
    { action: 'reply', intent: 'Out of Office', reason: 'back from leave', they_said: 'Out until today', draft: 'Hi Ola, welcome back. Still keen to look at this?', question_for_alex: '' },
  ];
  const j = await run(cfg(), 'sean.followup');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 2, 'only Jane and Ola need a draft');
  assert.match(claudeCalls[0].body.system[1].text, /FOLLOW-UP/);
  assert.match(claudeCalls[0].body.messages[0].content, /Follow-up 1 of up to 4/);
  assert.equal(due.recF[RA.state], 'Needs Approval');
  assert.match(String(due.recF[RA.draft]), /notes are ready/);
  assert.equal(JSON.parse(String(due.recF[RA.policy])).kind, 'followup');
  assert.equal(due.recG[RA.state], 'Scheduled', 'prospect answered: left for the normal reply drafting');
  assert.equal(due.recH[RA.state], 'Thread Complete', 'all follow-ups sent');
  const ds = Object.values(decisions);
  assert.equal(ds.length, 2);
  assert.match(String(ds[0][DF.title]), /Follow-up 1 to Jane/);
  assert.equal(ds[0][DF.action], 'Approve Reply');
  const again = await run(cfg(), 'sean.followup');
  assert.match(String(again.job.result.message), /none new/);
  assert.equal(claudeCalls.length, 2, 'nothing drafted twice');
});

test('a dry run does not use up a follow-up: the live run after it still drafts', { skip }, async () => {
  due.recF = thread({ [RA.state]: 'Scheduled', [RA.dueAt]: '2026-11-24T15:00:00.000Z', [RA.followupType]: 'No Response', [EF.lastSent]: 'Last Email Sent By Dulcy', [EF.leadStatus]: 'Interested' });
  await run(cfg({ dryRun: true, liveStages: [] }), 'sean.followup');
  assert.equal(claudeCalls.length, 0);
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'r', they_said: 's', draft: 'Hi Jane, the notes are ready.', question_for_alex: '' }];
  const j = await run(cfg({ liveStages: ['sean.followup'] }), 'sean.followup');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 1);
  assert.equal(due.recF[RA.state], 'Needs Approval');
});


test('two prospects are never offered the same open time', { skip }, async () => {
  const slots = ['2026-11-25T19:30:00Z', '2026-11-25T21:00:00Z', '2026-11-25T21:30:00Z', '2026-11-26T15:00:00Z'];
  const a = pickTwo(await freeSlots(db, 'recWS', slots, 'recAdam'));
  await rememberOffered(db, 'recWS', a, 'recAdam');
  const b = pickTwo(await freeSlots(db, 'recWS', slots, 'recKara'));
  assert.equal(a.filter((x) => b.includes(x)).length, 0, `Adam ${a} vs Kara ${b}`);
  assert.deepEqual(pickTwo(await freeSlots(db, 'recWS', slots, 'recAdam')), a, 'the same prospect can be offered their own times again');
});

test('the client\'s Inbox Manager settings drive Echo: handoff "All replies" → nothing drafted; tone, length, instructions and links reach the prompt; a switched-off reply type is skipped', { skip }, async () => {
  emails.recM = thread();
  settings = [{ 'Enabled': true, 'Reply Handoff Mode': 'All Replies', 'Calendar Link': 'https://calendly.com/client/intro' }];
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded');
  assert.equal(claudeCalls.length, 0, 'client answers its own replies');
  assert.match(String(j.job.result.message), /left to the client/);
  assert.equal(Object.keys(decisions).length, 0);

  await db.query('TRUNCATE jobs, steps, receipts, events, sean_drafts RESTART IDENTITY CASCADE');
  settings = [{ 'Enabled': true, 'Reply Handoff Mode': 'Disabled', 'Response Tone': 'Direct', 'Response Length': 'Very Brief', 'Agent First Name': 'Ryan', 'Agent Last Name': 'Labrie',
    'Company Context Override': 'Never mention pricing. Always offer the 2-minute video first.', 'Enabled Reply Types': ['Interested', 'Meeting Request'],
    'Knowledge Base JSON': JSON.stringify({ enabled: true, assets: [{ description: 'Contractor 2-minute video', url: 'https://sendspark.com/share/abc' }] }), 'Calendar Link': 'https://calendly.com/client/intro' }];
  claudeAnswers = [{ action: 'reply', intent: 'Cost Objection', reason: 'price question', they_said: 'What does it cost?', draft: 'Hi Jane, it depends.', question_for_alex: '' }];
  await run(cfg());
  const system = claudeCalls[0].body.system.map((b: any) => b.text).join('\n');
  assert.match(system, /Tone: Direct/);
  assert.match(system, /under 35 words/);
  assert.match(system, /You write as Ryan Labrie/);
  assert.match(system, /Never mention pricing/);
  assert.match(system, /sendspark\.com\/share\/abc/);
  assert.equal(emails.recM[RA.state], 'Skipped', 'Cost Objection is not an enabled reply type for this client');
  assert.match(String(emails.recM[RA.seanReason]), /switched off for this client/);
  assert.equal(Object.keys(decisions).length, 0);
});

test('client set to Autopilot: the draft is approved for the engine sender (no ✅ card); Approval Required still asks', { skip }, async () => {
  settings = [{ Enabled: true, 'Default Mode': 'Autopilot', 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  emails.recA = thread();
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'asked about fit', they_said: 'Wants to know more', draft: 'Hi Jane, does Tue 2pm ET work?', question_for_alex: '', confidence: 97 }];
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(emails.recA[RA.humanAction], 'Approve Draft');
  const pol = JSON.parse(String(emails.recA[RA.policy]));
  assert.equal(pol.auto, true); assert.equal(pol.autoSent, 1); assert.equal(pol.confidence, 97);
  assert.equal(Object.values(decisions).filter((d) => d[DF.action] === 'Approve Reply').length, 0, 'no approval card');

  await db.query('TRUNCATE sean_drafts'); decisions = {};
  settings = [{ Enabled: true, 'Default Mode': 'Approval Required', 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  emails.recB = thread({ [EF.leadName]: 'Bob', [EF.replyId]: '556' }); delete emails.recA;
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'fit', they_said: 'More', draft: 'Hi Bob, does Wed work?', question_for_alex: '', confidence: 99 }];
  const j2 = await run(cfg());
  assert.equal(j2.job.status, 'succeeded', j2.job.error ?? '');
  assert.equal(emails.recB[RA.humanAction], 'None');
  assert.equal(Object.values(decisions).filter((d) => d[DF.action] === 'Approve Reply').length, 1);
});

test('out of office: never answered (even when the client answered them before); one follow-up the day after the return date', { skip }, async () => {
  // Alex 2026-12-01: "reply with nothing", no "no rush" note; the return date schedules ONE follow-up.
  // A return date 10 days ahead, so the test does not expire (it was a fixed "Dec 3").
  const back = new Date(Date.now() + 10 * 86_400_000);
  const backText = back.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const okDays = [1, 2, 3, 4].map((n) => day(new Date(back.getTime() + n * 86_400_000)));
  emails.recO = thread({ [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: `I am out of office until ${backText}.` });
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 0, 'no model call');
  assert.match(String(j.job.result?.message ?? JSON.stringify(j.job)), /out of office \/ check back later: no reply, one follow-up scheduled/);
  assert.equal(emails.recO[RA.state], 'Scheduled');
  assert.equal(emails.recO[RA.draft], '');
  const p = JSON.parse(String(emails.recO[RA.policy]));
  assert.ok(okDays.includes(p.followUpOn), `the day after ${backText} (a weekend moves to Monday): got ${p.followUpOn}, want one of ${okDays.join(', ')}`);
  assert.match(p.scheduledLabel, /\(back from OOO\)$/);

  // Turned on in the old settings: still no reply.
  await db.query('TRUNCATE sean_drafts');
  emails.recO = thread({ [EF.leadStatus]: 'Out Of Office', [EF.latestReply]: 'I am out of office until Dec 3.' });
  settings = [{ Enabled: true, 'Enabled Reply Types': ['Interested', 'Out of Office'], 'OOO Mode': 'Auto Send', 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  const j2 = await run(cfg());
  assert.equal(j2.job.status, 'succeeded', j2.job.error ?? '');
  assert.equal(claudeCalls.length, 0);
  assert.equal(emails.recO[RA.state], 'Scheduled');
  assert.equal(emails.recO[RA.humanAction], 'None', 'nothing is sent');
});

test('Echo offers on-the-hour or half-hour times when a calendar returns 5-minute steps (Outlook)', () => {
  const s = ['2026-11-30T15:25:00Z', '2026-11-30T15:30:00Z', '2026-11-30T15:35:00Z', '2026-12-01T14:05:00Z', '2026-12-01T14:30:00Z'];
  assert.deepEqual(pickTwo(s), ['2026-11-30T15:30:00Z', '2026-12-01T14:30:00Z']);
  assert.deepEqual(pickTwo(['2026-11-30T15:25:00Z', '2026-12-01T14:05:00Z']), ['2026-11-30T15:25:00Z', '2026-12-01T14:05:00Z'], 'odd times still offered when nothing else is free');
});

// ---------- "Have Echo redo it" (HQ Inbox → Old drafts with a link, 2026-11-28) ----------
async function runRedo(conf: Config, rec: string, kind = 'sean.draft') {
  const q = await enqueue(db, { kind, recordId: rec, input: { redo: rec }, dryRun: conf.dryRun && !conf.liveStages.includes(kind), maxAttempts: 3, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
test('redo: one pending link draft is drafted again (redo instruction), never auto-sent, the task closes; blocked ones are not', { skip }, async () => {
  await db.query('TRUNCATE hq_agent_tasks RESTART IDENTITY CASCADE');
  settings = [{ Enabled: true, 'Default Mode': 'Autopilot', 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  emails.recREDO0000000001 = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [EF.lastSent]: 'Last Email Sent By Prospect', [RA.draft]: 'Grab a time: https://calendly.com/client/intro', [RA.updatedAt]: '2026-11-24T15:05:00.000Z', [RA.policy]: JSON.stringify({ agent: 'sean', calendarEvidence: { times: [], link: 'https://calendly.com/client/intro' } }) });
  await upsertAgentTask(db, { agent: 'Echo', key: redoKey('recREDO0000000001'), title: redoTitle('Jane Doe', 'Acme'), status: 'in_progress' });
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'asked about cost', they_said: 'Asked the cost', draft: 'Hi Jane, it depends on goals. Would Tue 2pm or Wed 10am ET work?', question_for_alex: '', confidence: 99 }];
  const j = await runRedo(cfg(), 'recREDO0000000001');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 1);
  assert.match(claudeCalls[0].body.messages[0].content, /Redo \(asked in HQ\)[\s\S]*Earlier draft:\nGrab a time/);
  assert.equal(emails.recREDO0000000001[RA.draft], 'Hi Jane, it depends on goals. Would Tue 2pm or Wed 10am ET work?');
  assert.equal(emails.recREDO0000000001[RA.state], 'Needs Approval');
  assert.equal(emails.recREDO0000000001[RA.humanAction], 'None', 'a redo is never auto-sent, even on Autopilot');
  assert.equal(Object.keys(decisions).length, 1, 'one approval card');
  const log = (await db.query(`SELECT reply_at, action FROM sean_drafts WHERE email_record='recREDO0000000001'`)).rows;
  assert.equal(log.length, 1); assert.match(log[0].reply_at, /^redo:/); assert.equal(log[0].action, 'reply');
  const task = (await db.query(`SELECT status, progress_note FROM hq_agent_tasks WHERE source_key=$1`, [redoKey('recREDO0000000001')])).rows[0];
  assert.equal(task.status, 'done'); assert.match(task.progress_note, /Waiting for approval/);

  // Someone already answered by hand: no Claude call, nothing written, the task says why.
  claudeCalls = [];
  emails.recREDO0000000002 = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.draft]: 'https://calendly.com/client/intro', [RA.policy]: '{}' });
  await upsertAgentTask(db, { agent: 'Echo', key: redoKey('recREDO0000000002'), title: redoTitle('Jane Doe', 'Acme'), status: 'in_progress' });
  const before = JSON.stringify(emails.recREDO0000000002);
  const k = await runRedo(cfg(), 'recREDO0000000002');
  assert.equal(k.job.status, 'succeeded');
  assert.equal(claudeCalls.length, 0);
  assert.equal(JSON.stringify(emails.recREDO0000000002), before);
  assert.match((await db.query(`SELECT progress_note FROM hq_agent_tasks WHERE source_key=$1`, [redoKey('recREDO0000000002')])).rows[0].progress_note, /Not redone: someone already answered/);
});

test('redo: a pending follow-up with a link is drafted again by sean.followup, never auto-sent', { skip }, async () => {
  await db.query('TRUNCATE hq_agent_tasks RESTART IDENTITY CASCADE');
  settings = [{ Enabled: true, 'Default Mode': 'Autopilot', 'Calendar Link': 'https://calendly.com/client/intro', 'Calendar Settings JSON': '{}' }];
  due.recREDO0000000003 = thread({ [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.dueAt]: '2026-11-20T15:00:00.000Z', [RA.followupType]: 'No Response', [EF.lastSent]: 'Last Email Sent By Dulcy', [RA.draft]: 'Any thoughts? https://calendly.com/client/intro', [RA.updatedAt]: '2026-11-20T15:05:00.000Z', [RA.policy]: JSON.stringify({ agent: 'sean', kind: 'followup', seanFollowupsSent: 0 }) });
  await upsertAgentTask(db, { agent: 'Echo', key: redoKey('recREDO0000000003'), title: redoTitle('Jane Doe', 'Acme'), status: 'in_progress' });
  claudeAnswers = [{ action: 'reply', intent: 'Interested', reason: 'open question', they_said: 'Asked the cost', draft: 'Jane, would Tue 2pm or Wed 10am ET suit to go through cost?', question_for_alex: '', confidence: 99 }];
  const j = await runRedo(cfg({ liveStages: ['sean.draft', 'sean.followup'] }), 'recREDO0000000003', 'sean.followup');
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(claudeCalls[0].body.messages[0].content, /Redo \(asked in HQ\)/);
  assert.equal(due.recREDO0000000003[RA.draft], 'Jane, would Tue 2pm or Wed 10am ET suit to go through cost?');
  assert.equal(due.recREDO0000000003[RA.humanAction], 'None');
  assert.equal(due.recREDO0000000003[RA.state], 'Needs Approval');
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key=$1`, [redoKey('recREDO0000000003')])).rows[0].status, 'done');
});

// ---------- Echo catch-up (Alex 2026-11-28): no draft yet → drafted next run; 3 failed runs → stop + tell ----------
const answer = (n: string) => ({ action: 'reply', intent: 'Interested', reason: 'fit', they_said: 'Wants to know more', draft: `Hi ${n}, does Tue 2pm ET work?`, question_for_alex: '', confidence: 99 });
const failRow = async (rec: string) => (await db.query(`SELECT attempts, gave_up_at, reported_at, last_error FROM echo_draft_failures WHERE email_record = $1`, [rec])).rows[0];

test('catch-up: a reply that fails never stops the others; tried again each run; after 3 runs Echo stops, the Inbox says why, Activity Log + Riley see it once', { skip }, async () => {
  emails.recBAD = thread({ [EF.leadName]: 'Bea Broken', [EF.replyId]: '601', [EF.latestReplyAt]: '2026-11-24T10:00:00.000Z' });
  emails.recOK = thread({ [EF.leadName]: 'Olly Okay', [EF.replyId]: '602', [EF.latestReplyAt]: '2026-11-24T12:00:00.000Z' });
  failPatch.add('recBAD');
  claudeAnswers = [answer('Bea'), answer('Olly')];
  const j1 = await run(cfg());
  assert.equal(j1.job.status, 'succeeded', j1.job.error ?? '');
  assert.equal(emails.recOK[RA.state], 'Needs Approval', 'the other reply is drafted');
  assert.equal(emails.recOK[RA.humanAction], 'None', 'Approval Required (the default): a draft waits for a person');
  assert.match(String(j1.job.result.message), /1 could not be drafted \(tried again next run\)/);
  let f = await failRow('recBAD');
  assert.deepEqual([f.attempts, f.gave_up_at], [1, null]); assert.match(f.last_error, /HTTP 422/);
  assert.equal(JSON.stringify(f).match(/Bea|Broken/), null, 'no prospect data in the engine database');
  // Run 2: only the failed one is tried again (the drafted one is not drafted twice).
  claudeAnswers = [answer('Bea')];
  const j2 = await run(cfg());
  assert.equal(j2.job.status, 'succeeded', j2.job.error ?? '');
  assert.equal(claudeCalls.length, 3);
  assert.equal((await failRow('recBAD')).attempts, 2);
  assert.equal(posted.filter((p) => p.table === ACTIVITY).length, 0, 'nothing reported before the third try');
  // Run 3: the third failure → Echo stops, tells the Activity Log once.
  claudeAnswers = [answer('Bea')];
  const j3 = await run(cfg());
  assert.match(String(j3.job.result.message), /1 given up after 3 tries/);
  f = await failRow('recBAD');
  assert.equal(f.attempts, 3); assert.ok(f.gave_up_at && f.reported_at);
  const act = posted.filter((p) => p.table === ACTIVITY);
  assert.equal(act.length, 1);
  assert.match(String(act[0].fields[AF.event]), /Echo couldn't draft 1 reply after 3 tries/);
  assert.match(String(act[0].fields[AF.details]), /Bea Broken at Acme .*HTTP 422/);
  assert.equal(act[0].fields[AF.agent], 'Echo');
  // Run 4: not tried again, not told again.
  const j4 = await run(cfg());
  assert.equal(claudeCalls.length, 4, 'no Claude call for a reply Echo gave up on');
  assert.match(String(j4.job.result.message), /1 Echo gave up on \(3 tries/);
  assert.equal(posted.filter((p) => p.table === ACTIVITY).length, 1, 'told once');
  // Riley (riley.collect → System Issues): one problem, record ids only.
  const probs = await echoProblems(db, new Date(Date.now() - 3_600_000));
  assert.equal(probs.length, 1);
  assert.equal(probs[0].where, 'sean.draft');
  assert.deepEqual(probs[0].details.emailsRecords, ['recBAD']);
  assert.match(probs[0].error, /^Echo could not draft: .*422/);
  assert.equal(JSON.stringify(probs).match(/Bea|@/), null);
  // The Inbox: "Echo couldn't draft: <reason>" on the No draft yet thread.
  const names = { rec: new Map([['recynyHPighsOPpjd', 'Twenty West Roofing']]), bison: new Map<string, string>() };
  const row = toRow({ id: 'recBAD', fields: { ...emails.recBAD, [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadStatus]: 'Interested' } } as any, names)!;
  assert.equal(row.tab, 'nodraft');
  const [noted] = await withEchoNotes(db, [row]);
  assert.equal(noted.echoFailed, true);
  assert.match(noted.echoNote, /^Echo couldn't draft: .*422/);
  assert.match(noted.summary.next, /couldn't draft this one \(tried 3 times\)/);
  // A new message from the prospect is a new reply: Echo tries it afresh.
  failPatch.clear();
  emails.recBAD[EF.latestReplyAt] = '2026-11-25T10:00:00.000Z';
  claudeAnswers = [answer('Bea')];
  await run(cfg());
  assert.equal(emails.recBAD[RA.state], 'Needs Approval');
  assert.equal(emails.recBAD[RA.draft], 'Hi Bea, does Tue 2pm ET work?');
});

test('catch-up: an outage (every reply failing the same way) is not counted against the replies; the run fails instead', { skip }, async () => {
  emails.recX1 = thread({ [EF.replyId]: '701' });
  emails.recX2 = thread({ [EF.leadName]: 'Bob', [EF.replyId]: '702', [EF.latestReplyAt]: '2026-11-24T16:00:00.000Z' });
  failPatch.add('recX1'); failPatch.add('recX2');
  claudeAnswers = [answer('Jane'), answer('Bob')];
  const q = await enqueue(db, { kind: 'sean.draft', recordId: 'sean', input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  let job: any;
  for (let i = 0; i < 10; i++) { await runOnce(db, cfg()); job = (await getJob(db, q.job.id))!.job; if (['succeeded', 'failed', 'needs_review'].includes(job.status)) break; }
  assert.equal(job.status, 'failed');
  assert.match(String(job.error), /not counted against them/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM echo_draft_failures`)).rows[0].n, 0);
});

test('catch-up never drafts twice: a row already holding a draft for this message is left alone; a reply with no client file counts as a try', { skip }, async () => {
  emails.recP = thread({ [RA.state]: 'Needs Approval', [RA.draft]: 'Hi Jane, Tue 2pm?', [RA.policy]: JSON.stringify({ agent: 'sean', latestReplyAt: '2026-11-24T15:00:00.000Z' }) });
  emails.recL = thread({ [EF.leadName]: 'Leo Legacy', [EF.replyId]: '557', [RA.state]: 'Needs Approval', [RA.draft]: 'Hi Leo', [RA.updatedAt]: '2026-11-24T15:30:00.000Z' });
  emails.recN = thread({ [EF.leadName]: 'Nia Newer', [EF.replyId]: '558', [RA.state]: 'Needs Approval', [RA.draft]: 'Old draft', [RA.policy]: JSON.stringify({ agent: 'sean', latestReplyAt: '2026-11-23T09:00:00.000Z' }) });
  emails.recW = thread({ [EF.leadName]: 'Wes Nofile', [EF.replyId]: '559', [EF.workspace]: '999' });
  claudeAnswers = [answer('Nia')];
  const j = await run(cfg());
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(claudeCalls.length, 1, 'only the reply whose draft answers an older message');
  assert.equal(emails.recP[RA.draft], 'Hi Jane, Tue 2pm?');
  assert.equal(emails.recL[RA.draft], 'Hi Leo');
  assert.equal(emails.recN[RA.draft], 'Hi Nia, does Tue 2pm ET work?');
  assert.match(String(j.job.result.message), /2 already had a draft/);
  assert.deepEqual(Object.values(decisions).map((d) => d[DF.emailsRecord]), ['recN'], 'one card, for the new draft only');
  assert.match((await failRow('recW')).last_error, /no client file for workspace 999/);
  const again = await run(cfg());
  assert.equal(again.job.status, 'succeeded');
  assert.equal(claudeCalls.length, 1, 'nothing drafted twice');
  assert.equal(Object.keys(decisions).length, 1);
  assert.equal((await failRow('recW')).attempts, 2, 'one try per run');
});

test('catch-up helpers: the sweep is at least hourly; transient errors; which drafts answer this message', () => {
  assert.equal(catchUpEveryMin(0), 60); assert.equal(catchUpEveryMin(360), 60); assert.equal(catchUpEveryMin(15), 15); assert.equal(catchUpEveryMin(60), 60);
  assert.equal(isTransient(new Error('Claude: 529 overloaded')), true);
  assert.equal(isTransient(new Error('Airtable: HTTP 429')), true);
  assert.equal(isTransient(new Error('Airtable refused the request: HTTP 422 bad value')), false);
  const at = '2026-11-24T15:00:00.000Z';
  assert.equal(hasDraftFor({ [RA.state]: 'Needs Approval', [RA.draft]: 'x', [RA.policy]: JSON.stringify({ latestReplyAt: at }) }, at), true);
  assert.equal(hasDraftFor({ [RA.state]: 'Needs Approval', [RA.draft]: 'x', [RA.policy]: JSON.stringify({ latestReplyAt: '2026-11-20T00:00:00.000Z' }) }, at), false, 'a draft for an older message');
  assert.equal(hasDraftFor({ [RA.state]: 'Needs Approval', [RA.draft]: 'x', [RA.updatedAt]: '2026-11-24T16:00:00.000Z' }, at), true, 'an older draft written after the message');
  assert.equal(hasDraftFor({ [RA.state]: 'Sent', [RA.draft]: 'x', [RA.policy]: JSON.stringify({ latestReplyAt: at }) }, at), false);
  assert.equal(hasDraftFor({ [RA.state]: 'Needs Approval', [RA.draft]: '' }, at), false);
});
