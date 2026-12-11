// HQ Inbox redevelopment (Round 8, 2026-11-28): every thread in exactly one status (counts add up),
// Unsorted (no client / no campaign), the VA queue (biggest first, "all caught up" only when truly
// zero), plain-English summaries, "Ask Echo to rewrite" (Echo's own drafting path, nothing sent,
// bounded), the draft history and approval trail, the settings that applied, and the placeholder
// guard on every Inbox send. Fake data only.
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
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { EMAILS, EF, RA, SETTINGS } from '../src/agents/emailsFields.js';
import { CATEGORIES, CATEGORY_LABEL, WORKSPACES, XF, _resetInboxCache, categoryCounts, categoryOf, clientCounts, inClient, replierClientsOf, inFilter, inWhen, inboxFormula, tabOf, toRow } from '../src/hq/inbox.js';
import { priorityOf, summaryOf, intentWords } from '../src/hq/inboxSummary.js';
import { caughtUpOf, queueOrder } from '../src/hq/inboxQueue.js';
import { draftVersions, recordDraftEvent, whoLabel, type DraftEvent } from '../src/hq/draftHistory.js';
import { appliedSettings, trailOf, whoSent } from '../src/hq/inboxThread.js';
import { askOf, askTag, redoDone, redoInstruction } from '../src/agents/redo.js';
import { SF } from '../src/hq/replier.js';
import type { ThreadMsg } from '../src/hq/thread.js';
import { _resetClientCache } from '../src/hq/tasks.js';
import { _resetClientsCache } from '../src/hq/clients.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const HQ_HOST = 'hq.test.local';
const PW = 'correct horse battery staple';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: { table: string; id: string; fields: Record<string, unknown> }[];
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: String(fields._created ?? '2026-11-25T10:00:00.000Z') })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recNEW${String(Object.keys(tables[table] ?? {}).length).padStart(11, '0')}`; (tables[table] ??= {})[id] = { ...fields }; writes.push({ table, id, fields }); return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign(((tables[table] ??= {})[id] ??= {}), fields); writes.push({ table, id, fields }); },
};
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
interface Res { status: number; body: any }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<Res> {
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
  tables = {}; writes = []; _resetClientCache(); _resetClientsCache(); _resetInboxCache();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_agent_tasks, hq_settings_log, hq_draft_events, sean_drafts, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});

// ---------- fake threads (fictional people and companies) ----------
const H = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
const thread = (over: Record<string, unknown> = {}) => ({
  [EF.leadName]: 'Pat Prospect', [EF.leadEmail]: 'pat@buyer-example.com', [EF.company]: 'Buyer Example Co', [EF.subject]: 'Leads', [EF.latestReply]: 'What does it cost?',
  [EF.latestReplyAt]: H(2), [EF.lastSent]: 'Last Email Sent By Prospect', [EF.leadStatus]: 'Interested', [EF.workspace]: '1', [EF.replyUuid]: 'uuid-1', [EF.campaign]: '[Acme] Roofers',
  [RA.state]: 'Needs Approval', [RA.intent]: 'Info Request', [RA.draft]: 'Hi Pat,\n\nIt depends on volume. Tue 2pm or Wed 10am ET for 15 minutes?', [RA.humanAction]: 'None', [RA.clients]: ['recWSACME00000001'],
  [RA.policy]: JSON.stringify({ agent: 'sean', they_said: 'Asked what it costs', confidence: 72, reviewWhy: 'Approval Required for this client', calendarEvidence: { times: ['Tue, Dec 1, 2:00 PM EST', 'Wed, Dec 2, 10:00 AM EST'], link: '' } }),
  ...over,
});
function seed() {
  tables[WORKSPACES] = {
    recWSACME00000001: { ID: '1', Name: 'Acme Roofing', Status: 'Active' },
    recWSOLD000000001: { ID: '5', Name: 'Old Client Co', Status: 'Inactive' },
  };
  tables[EMAILS] = {
    recTHREADQ0000001: thread(), // has a question
    recTHREADQ0000002: thread({ [EF.leadName]: 'Mia Meeting', [RA.intent]: 'Meeting Request', [EF.latestReplyAt]: H(1), [RA.policy]: JSON.stringify({ they_said: 'Wants a call next week' }) }), // wants to talk
    recTHREADQ0000003: thread({ [EF.leadName]: 'Ola Objection', [RA.intent]: 'Cost Objection', [EF.latestReplyAt]: H(5) }), // a concern
    recTHREADQ0000004: thread({ [EF.leadName]: 'Fay Followup', [RA.policy]: JSON.stringify({ kind: 'followup', followupNumber: 2, followupType: 'No Response' }), [EF.lastSent]: 'Last Email Sent By Dulcy', [EF.latestReplyAt]: H(30) }),
    recTHREADQ0000005: thread({ [EF.leadName]: 'Nora Nodraft', [RA.state]: 'Sent', [RA.draft]: '', [EF.latestReplyAt]: H(0.5) }), // they wrote again: no draft yet
    recTHREADQ0000006: thread({ [EF.leadName]: 'Una Unsorted', [RA.clients]: [], [EF.workspace]: '99', [EF.latestReplyAt]: H(3) }), // no client matched
    recTHREADQ0000007: thread({ [EF.leadName]: 'Cal NoCampaign', [EF.campaign]: '', [RA.state]: 'Scheduled', [EF.lastSent]: 'Last Email Sent By Dulcy', [EF.latestReplyAt]: H(48) }), // waiting, no campaign
    recTHREADQ0000008: thread({ [EF.leadName]: 'Lou Lost', [RA.state]: 'Sent', [EF.stage]: 'Closed -- Not Moving Forward', [EF.latestReplyAt]: H(72) }),
    recTHREADQ0000009: thread({ [EF.leadName]: 'Bea Booked', [RA.state]: 'Sent', [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: H(10) }),
    recTHREADQ0000010: thread({ [EF.leadName]: 'Ian Inactive', [RA.clients]: ['recWSOLD000000001'], [EF.workspace]: '5', [RA.state]: 'Skipped', [EF.latestReplyAt]: H(200) }),
  };
}

// ---------- pure ----------
test('statuses: no draft yet, lost and skipped are closed, a skipped thread they wrote to again needs a reply', () => {
  const f = (o: Record<string, unknown>) => tabOf(thread(o));
  assert.equal(f({}), 'approve');
  assert.equal(f({ [RA.state]: 'Sent' }), 'nodraft', 'they wrote after our send');
  assert.equal(f({ [RA.state]: '' }), 'nodraft', 'Echo has not looked yet');
  assert.equal(f({ [RA.state]: 'Sent', [EF.dnc]: true }), null, 'do not contact: no reply');
  assert.equal(f({ [RA.state]: 'Sent', [RA.intent]: 'Not Interested', [EF.leadStatus]: 'Not Interested' }), null, 'not interested: nothing to answer');
  assert.equal(f({ [RA.state]: 'Sent', [EF.stage]: 'Lost' }), 'closed');
  assert.equal(f({ [RA.state]: 'Skipped' }), 'closed');
  assert.equal(f({ [RA.state]: 'Skipped', [RA.updatedAt]: H(5), [EF.latestReplyAt]: H(1) }), 'nodraft', 'a new message after the skip');
  assert.equal(f({ [RA.state]: 'Skipped', [RA.updatedAt]: H(1), [EF.latestReplyAt]: H(5) }), 'closed');
});

test('priority (biggest first) and the plain-English summary', () => {
  assert.equal(priorityOf({ intent: 'Meeting Request', kind: 'reply' }), 1);
  assert.equal(priorityOf({ intent: 'Interested', kind: 'reply' }), 1);
  assert.equal(priorityOf({ intent: 'Info Request', kind: 'reply' }), 2);
  assert.equal(priorityOf({ intent: 'Process Objection', kind: 'reply' }), 3);
  assert.equal(priorityOf({ intent: 'Out of Office', kind: 'reply' }), 4);
  assert.equal(priorityOf({ intent: 'Meeting Request', kind: 'followup' }), 4, 'our nudges come after real replies');
  assert.equal(priorityOf({ intent: 'Other', kind: 'reply', booksAt: 'Wed Dec 3, 5:00 PM ET' }), 1, 'they agreed a time');
  assert.equal(intentWords('Cost Objection'), 'pushed back on price');
  const base = { intent: 'Info Request', theySaid: 'asked for pricing; wants a call next week', kind: 'reply' as const, followup: 0, followupType: '', status: 'approve', booksAt: '', bookedLine: '', gap: false, question: '', offered: ['Tue, Dec 1, 2:00 PM EST', 'Wed, Dec 2, 10:00 AM EST'], bookingLink: false, nextFollowUp: null, pressed: '', hasDraft: true };
  assert.deepEqual(summaryOf(base), { said: 'Asked for pricing; wants a call next week.', next: "Echo's draft offers Tue, Dec 1, 2:00 PM or Wed, Dec 2, 10:00 AM." });
  assert.match(summaryOf({ ...base, gap: true, question: 'What is the price for 2 seats?' }).next, /needs a fact from you before this can go: What is the price/);
  assert.match(summaryOf({ ...base, booksAt: 'Wed Dec 3, 5:00 PM ET' }).next, /^Send books Wed Dec 3, 5:00 PM on the client's calendar/);
  assert.equal(summaryOf({ ...base, theySaid: '', intent: 'Meeting Request' }).said, 'The prospect wants a meeting.');
  assert.equal(summaryOf({ ...base, kind: 'followup', followup: 2, followupType: 'No Response', offered: [] }).said, 'No answer to our last email yet.');
  assert.match(summaryOf({ ...base, status: 'nodraft' }).next, /^No draft yet/);
  assert.equal(summaryOf({ ...base, pressed: 'Skip' }).next, 'Skipped: nothing is sent.');
});

test('queue order, all caught up, filters and counts that add up', () => {
  seed();
  const names = { rec: new Map([['recWSACME00000001', 'Acme Roofing'], ['recWSOLD000000001', 'Old Client Co']]), bison: new Map<string, string>(), active: new Set(['acmeroofing']) };
  const rows = Object.entries(tables[EMAILS]).map(([id, fields]) => toRow({ id, fields } as any, names)!).filter(Boolean);
  const ready = rows.filter((r) => r.tab === 'approve').sort(queueOrder).map((r) => r.prospect);
  assert.deepEqual(ready, ['Mia Meeting', 'Una Unsorted', 'Pat Prospect', 'Ola Objection', 'Fay Followup'], 'wants to talk → question (oldest first) → concern → other');
  assert.equal(caughtUpOf(0, 0, false), true);
  assert.equal(caughtUpOf(0, 1, false), false, 'a reply waiting for a draft is not caught up');
  assert.equal(caughtUpOf(0, 0, true), false, 'an incomplete read is never caught up');
  const una = rows.find((r) => r.prospect === 'Una Unsorted')!;
  assert.deepEqual([una.home, una.clientKey, una.client, una.category], ['no-client', '', 'Workspace 99', 'new']);
  const cal = rows.find((r) => r.prospect === 'Cal NoCampaign')!;
  assert.deepEqual([cal.home, cal.category], ['', 'followups'], 'a known client with no campaign is not Unsorted (Alex 2026-11-28)');
  assert.equal(rows.find((r) => r.prospect === 'Ian Inactive')!.clientActive, false);
  assert.equal(inFilter(una, 'unsorted'), true);
  assert.equal(inFilter(una, 'needs'), true, 'an Unsorted reply still needs a reply');
  assert.equal(inFilter(una, 'interested'), false, 'Unsorted is its own box, not inside a category');
  assert.equal(inClient(una, '_none'), true);
  assert.equal(inClient(rows.find((r) => r.prospect === 'Ian Inactive')!, '_inactive'), true);
  const per = clientCounts(rows);
  assert.equal(per.reduce((n, c) => n + c.count, 0), rows.length, 'per-client counts add up');
  assert.deepEqual(per.map((c) => c.key), ['acmeroofing', 'oldclientco', '_none'], 'active first, No client last');
  const rep = replierClientsOf(rows).map((c) => c.key);
  assert.equal(rep.includes('oldclientco'), false, 'an inactive client is not in the Replier settings links (Lead Flo, 2026-12-03)');
  assert.equal(rep.includes('acmeroofing'), rows.some((r) => r.clientKey === 'acmeroofing' && r.wsRec), 'an active client with a workspace stays');
  assert.equal(inWhen(H(1), 'today') || inWhen(H(1), '7d'), true);
  assert.equal(inWhen(H(24 * 10), '7d'), false);
  assert.equal(inWhen('', '30d'), false);
  assert.equal(inWhen('', ''), true);
});

test('draft history: who did it, the versions, who sent each reply, the trail', () => {
  assert.equal(whoLabel('Josh', 'member'), 'Josh (VA)');
  assert.equal(whoLabel('Alex', 'owner'), 'Alex');
  assert.equal(whoLabel('Echo', ''), 'Echo');
  assert.equal(whoLabel('Echo', '', true), 'AI auto');
  const ev = (id: number, kind: DraftEvent['kind'], o: Partial<DraftEvent> = {}): DraftEvent => ({ id, kind, by: 'Echo', role: '', text: '', ask: '', jobId: null, auto: false, at: H(10 - id), who: 'Echo', ...o });
  const events = [
    ev(1, 'echo_draft', { text: 'Hi Pat, here is a long answer about pricing and our process. Tue 2pm or Wed 10am?' }),
    ev(2, 'rewrite_ask', { by: 'Josh', role: 'member', who: 'Josh (VA)', ask: 'Make it shorter' }),
    ev(3, 'rewrite_done', { text: 'Hi Pat, it depends on volume. Tue 2pm or Wed 10am?' }),
    ev(4, 'edit_sent', { by: 'Josh', role: 'member', who: 'Josh (VA)', text: 'Hi Pat, it depends on volume. Tue 2pm or Wed 11am?' }),
  ];
  const v = draftVersions(events, 'Hi Pat, it depends on volume. Tue 2pm or Wed 10am?');
  assert.deepEqual(v.map((x) => [x.n, x.how, x.who, x.ask]), [[1, 'echo', 'Echo', ''], [2, 'rewrite', 'Echo', 'Make it shorter'], [3, 'edited', 'Josh (VA)', '']]);
  assert.deepEqual(draftVersions([], 'Old draft').map((x) => x.how), ['now'], 'a draft from before the history');
  const msg = (who: ThreadMsg['who'], body: string, kind: ThreadMsg['kind'] = 'reply'): ThreadMsg => ({ who, name: '', email: '', at: H(1), body, quoted: '', kind, step: null, stepFrom: null, latest: false });
  const tl = whoSent([msg('us', 'Hey Pat, could I build you a list?', 'sequence'), msg('them', 'What does it cost?'), msg('us', 'Hi Pat, it depends on volume. Tue 2pm or Wed 11am?'), msg('us', 'An old reply sent by hand')], events);
  assert.deepEqual(tl.map((m) => m.by), ['Campaign', '', 'Josh (VA)', '']);
  assert.equal(whoSent([msg('us', 'Back on the 3rd? No rush.')], [ev(1, 'echo_draft', { auto: true, text: 'Back on the 3rd? No rush.' })])[0].by, 'AI auto');
  const trail = trailOf([{ id: 'recDEC0000000001A', title: 'Reply to Pat', status: 'Approved', by: 'Josh', decidedAt: events[3].at, created: H(8.5) }], events);
  assert.deepEqual(trail.map((t) => t.what), ['Wrote a draft', 'Put it up for approval: Reply to Pat', 'Asked Echo to rewrite it: "Make it shorter"', 'Rewrote the draft', 'Sent an edited reply'], 'the decision approval is not said twice');
});

test('rewrite asks: one line, bounded, an instruction that keeps the rules; applied settings line', () => {
  assert.equal(askOf({ ask: '  offer\nTuesday\u0000 instead ' }), 'offer Tuesday instead');
  assert.equal(askOf({ ask: 'x'.repeat(500) }).length, 300);
  assert.equal(askOf({}), '');
  assert.notEqual(askTag('shorter'), askTag('offer Tuesday'));
  assert.equal(askTag(''), '');
  const ins = redoInstruction('Old draft text', 'offer Tuesday');
  assert.match(ins, /Rewrite \(asked in HQ[^)]*\): "offer Tuesday"/);
  assert.match(ins, /wins over the request/);
  assert.match(ins, /Earlier draft:\nOld draft text/);
  assert.match(redoInstruction('Old'), /booking link instead of two specific times/, 'the link redo is unchanged');
  const rep: any = { client: { id: 'recWSACME00000001', name: 'Acme Roofing' }, found: true, values: { tone: 'Warm', length: 'Brief', alwaysReview: ['Cost Objection'], defaultMode: 'Approval Required', minConfidence: 90, maxAuto: 3, replyTypes: [], handoff: 'Disabled', enabled: true, officeStart: '09:00', officeEnd: '17:00', timezone: 'America/New_York', noWeekends: true }, summaries: { calendar: { status: 'Connected', jsonStatus: 'connected', timesOff: false } } };
  const s = appliedSettings(rep, { mode: 'approval', label: 'Approval', why: '', lines: [], clientId: 'recWSACME00000001', clientName: 'Acme Roofing', found: true }, 'Cost Objection', { confidence: 72, auto: false, why: 'Approval Required for this client', action: 'reply' });
  assert.equal(s.rulesLine, 'Warm · Brief · Every draft waits for a person · Always a person: Cost Objection · Calendar connected (two real times)');
  assert.deepEqual([s.thisTypeAlwaysReview, s.echoConfidence, s.officeHours], [true, 72, '09:00 to 17:00 America/New_York, no weekends']);
  assert.match(appliedSettings(null, null, '', { confidence: null, auto: false, why: '', action: '' }).rulesLine, /^No AI replier settings/);
});

// ---------- API ----------
test('GET /inbox: categories add up, Unsorted, client and date filters, search by email', { skip }, async () => {
  seed();
  const cookie = await login();
  const r = (await call('GET', '/hq/api/inbox?tab=all', { cookie })).body;
  assert.deepEqual(r.counts, { approve: 5, nodraft: 1, waiting: 1, booked: 1, handed: 0, closed: 2 });
  assert.deepEqual(r.categories, { meeting: 1, interested: 3, new: 1, followups: 2, won: 1, lost: 2, unsorted: 0 });
  assert.deepEqual([r.check.total, r.check.sum, r.check.ok, r.check.statusSum], [10, 10, true, 10]);
  assert.deepEqual(r.unsorted, { total: 1, noClient: 1 });
  assert.equal(r.noDraftBy.interested, 1, '"No draft yet" is a flag inside the category');
  assert.equal(r.clients.reduce((n: number, c: any) => n + c.count, 0), 10, 'per-client counts add up to the total');
  assert.equal(r.clients.find((c: any) => c.key === '_none').name, 'No client');
  const un = (await call('GET', '/hq/api/inbox?tab=unsorted', { cookie })).body;
  assert.deepEqual(un.rows.map((x: any) => [x.prospect, x.home]), [['Una Unsorted', 'no-client']], 'no campaign alone is not Unsorted');
  assert.equal((await call('GET', '/hq/api/inbox', { cookie })).body.tab, 'approve', 'no filter = the old API default (HQ always names one)');
  const needs = (await call('GET', '/hq/api/inbox?tab=needs', { cookie })).body;
  assert.equal(needs.total, 6, 'draft ready (5) + no draft yet (1)');
  const old = (await call('GET', '/hq/api/inbox?tab=skipped', { cookie })).body;
  assert.equal(old.tab, 'closed', 'old Skipped links open Closed');
  assert.equal((await call('GET', '/hq/api/inbox?tab=all&when=today', { cookie })).body.rows.every((x: any) => Date.now() - Date.parse(x.at) < 86_400_000), true);
  assert.equal((await call('GET', '/hq/api/inbox?tab=all&when=7d', { cookie })).body.total, 9, 'Ian (200 h ago) is out');
  assert.equal((await call('GET', '/hq/api/inbox?tab=all&client=_inactive', { cookie })).body.rows[0].prospect, 'Ian Inactive');
  assert.equal((await call('GET', '/hq/api/inbox?tab=all&q=pat%40buyer-example', { cookie })).body.total, 10, 'search by email');
  assert.equal((await call('GET', '/hq/api/inbox?tab=all&q=nora', { cookie })).body.rows[0].summary.next.startsWith('No draft yet'), true);
});

// ---------- Categories (Alex 2026-11-28: "like Airtable") and untracked replies ----------
test('categories: each thread in exactly one of Meeting requested, Interested, New replies, Follow-ups, Won, Lost; Unsorted only without a client', () => {
  const c = (o: Partial<Parameters<typeof categoryOf>[0]>) => categoryOf({ tab: 'approve', home: '', intent: '', kind: 'reply', booksAt: '', untracked: false, ...o });
  assert.equal(c({ intent: 'Meeting Request' }), 'meeting');
  assert.equal(c({ intent: 'Other', booksAt: 'Wed Dec 3, 5:00 PM ET' }), 'meeting', 'they agreed a time');
  for (const i of ['Interested', 'Info Request', 'Information Request', 'Cost Objection', 'Process Objection']) assert.equal(c({ intent: i }), 'interested', i);
  assert.equal(c({ intent: 'Wrong Person' }), 'new');
  assert.equal(c({ intent: '', tab: 'nodraft' }), 'new', 'not classified yet');
  assert.equal(c({ kind: 'followup', intent: 'Interested' }), 'followups', 'a follow-up draft');
  assert.equal(c({ tab: 'waiting', intent: 'Interested' }), 'followups', 'we wrote last, a follow-up is planned');
  assert.equal(c({ tab: 'booked', intent: 'Interested' }), 'won');
  assert.equal(c({ tab: 'closed', intent: 'Interested' }), 'lost', 'lost or skipped');
  assert.equal(c({ tab: 'handed', intent: 'Meeting Request' }), 'meeting', 'handed to the client keeps its category');
  assert.equal(c({ untracked: true, intent: 'Interested', tab: 'nodraft' }), 'new', 'an untracked reply is a New reply');
  assert.equal(c({ untracked: true, tab: 'booked' }), 'won');
  assert.equal(c({ home: 'no-client', tab: 'booked' }), 'new', 'no client → New replies (Alex: Unsorted is New replies)');
  assert.deepEqual(Object.keys(CATEGORY_LABEL), [...CATEGORIES, 'unsorted']);
  assert.deepEqual(CATEGORIES.map((k) => CATEGORY_LABEL[k]), ['Meeting requested', 'Interested', 'New replies', 'Follow-ups', 'Won', 'Lost']);
  const counts = categoryCounts([{ category: 'meeting', tab: 'nodraft' }, { category: 'new', tab: 'approve' }, { category: 'unsorted', tab: 'nodraft' }]);
  assert.deepEqual([counts.sum, counts.ok, counts.noDraft.meeting, counts.noDraft.unsorted, counts.categories.lost], [3, true, 1, 1, 0]);
});

test('untracked replies: a known client → New replies (any type but the filtered ones); no client → Unsorted; a known client with no campaign → its normal category', { skip }, async () => {
  tables[WORKSPACES] = { recWSACME00000001: { ID: '1', Name: 'Acme Roofing', Status: 'Active' } };
  const u = (o: Record<string, unknown>) => thread({ [EF.campaign]: 'Untracked Reply', [RA.state]: '', [RA.draft]: '', [RA.intent]: '', [EF.leadStatus]: '', [RA.policy]: '', ...o });
  tables[EMAILS] = {
    recUNTRACKED00001: u({ [EF.leadName]: 'Cara Colleague', [EF.latestReply]: 'Pat forwarded me your note: who are you?' }), // not sure: no status
    recUNTRACKED00002: u({ [EF.leadName]: 'Ivy Interested', [EF.leadStatus]: 'Interested' }), // interested untracked
    recUNTRACKED00003: u({ [EF.leadName]: 'Otto Office', [EF.leadStatus]: 'Out Of Office' }), // an auto-reply: the filter set it aside
    recUNTRACKED00004: u({ [EF.leadName]: 'Ned Nope', [EF.leadStatus]: 'Not Interested' }),
    recUNTRACKED00005: u({ [EF.leadName]: 'Sid Spam', [EF.leadStatus]: 'Untracked Spam' }),
    recUNTRACKED00006: u({ [EF.leadName]: 'Una Nohome', [RA.clients]: [], [EF.workspace]: '99' }), // client unknown
    recMANUAL00000001: thread({ [EF.leadName]: 'Mo Manual', [EF.campaign]: '', [RA.state]: '', [RA.draft]: '', [EF.leadStatus]: 'Interested', [RA.intent]: '' }), // Josh marked interested by hand: no campaign
  };
  assert.match(inboxFormula(), /\{Campaign Name\}='Untracked Reply'/);
  assert.match(inboxFormula(), /'Untracked Spam'/, 'the filtered ones are not read');
  const names = { rec: new Map([['recWSACME00000001', 'Acme Roofing']]), bison: new Map<string, string>() };
  const rows = Object.entries(tables[EMAILS]).map(([id, fields]) => toRow({ id, fields } as any, names)).filter((x): x is NonNullable<typeof x> => !!x);
  const by = (n: string) => rows.find((r) => r.prospect === n);
  assert.deepEqual([by('Cara Colleague')?.category, by('Cara Colleague')?.tab, by('Cara Colleague')?.untracked, by('Cara Colleague')?.echoDrafts], ['new', 'nodraft', true, false]);
  assert.match(by('Cara Colleague')!.summary.next, /Echo drafts interested replies only/);
  assert.deepEqual([by('Ivy Interested')?.category, by('Ivy Interested')?.echoDrafts], ['new', true], 'Echo drafts it; it still sits in New replies');
  assert.equal(by('Otto Office'), undefined, 'auto-replies stay out');
  assert.equal(by('Ned Nope'), undefined);
  assert.equal(by('Sid Spam'), undefined, 'spam stays out');
  assert.deepEqual([by('Una Nohome')?.category, by('Una Nohome')?.home], ['new', 'no-client'], 'no client → New replies, tagged Client unknown');
  assert.deepEqual([by('Mo Manual')?.category, by('Mo Manual')?.home, by('Mo Manual')?.tab], ['interested', '', 'nodraft'], 'no campaign but a known client: normal category');
  // The API: category filter, the "No draft yet" flag, counts that add up.
  const cookie = await login();
  const all = (await call('GET', '/hq/api/inbox?tab=all', { cookie })).body;
  assert.deepEqual([all.check.total, all.check.ok, all.categories.new, all.categories.interested, all.categories.unsorted], [4, true, 3, 1, 0]);
  const news = (await call('GET', '/hq/api/inbox?tab=new', { cookie })).body;
  assert.deepEqual(news.rows.map((x: any) => x.prospect).sort(), ['Cara Colleague', 'Ivy Interested', 'Una Nohome'], 'no client → New replies too (Alex 2026-11-28)');
  assert.equal((await call('GET', '/hq/api/inbox?tab=new&nodraft=1', { cookie })).body.total, 3, 'all three have no draft yet (the no-client one too)');
  await db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,'reply','drafted')`, ['recUNTRACKED00002', tables[EMAILS].recUNTRACKED00002[EF.latestReplyAt]]);
  tables[EMAILS].recUNTRACKED00002[RA.state] = 'Needs Approval'; tables[EMAILS].recUNTRACKED00002[RA.draft] = 'Hi Ivy, Tue 2pm?';
  _resetInboxCache();
  const after = (await call('GET', '/hq/api/inbox?tab=new&nodraft=1', { cookie })).body;
  assert.deepEqual(after.rows.map((x: any) => x.prospect).sort(), ['Cara Colleague', 'Una Nohome']);
  assert.equal((await call('GET', '/hq/api/inbox?tab=new', { cookie })).body.total, 3, 'a draft does not move it out of New replies');
});

test('GET /inbox/queue: biggest first, replies waiting for a draft apart, caught up only at zero', { skip }, async () => {
  seed();
  const cookie = await login('josh@dulcy.io');
  const q = (await call('GET', '/hq/api/inbox/queue', { cookie })).body;
  assert.deepEqual(q.items.map((x: any) => x.prospect), ['Mia Meeting', 'Una Unsorted', 'Pat Prospect', 'Ola Objection', 'Fay Followup']);
  assert.deepEqual(q.noDraft.map((x: any) => x.prospect), ['Nora Nodraft']);
  assert.deepEqual([q.caughtUp, q.unsorted, q.byPriority[1], q.byPriority[2]], [false, 1, 1, 2]);
  assert.equal(JSON.stringify(q).match(/retainer|revenue|ltv|fee/i), null, 'no money for a member');
  // Echo's run log says the client answers its own replies: the "no draft" one is Handed, and nothing is left.
  await db.query(`INSERT INTO sean_drafts (email_record, reply_at, action, reason) VALUES ($1,$2,'client_off','Client reply handoff: All replies')`, ['recTHREADQ0000005', tables[EMAILS].recTHREADQ0000005[EF.latestReplyAt]]);
  for (const id of Object.keys(tables[EMAILS])) if (tables[EMAILS][id][RA.state] === 'Needs Approval') tables[EMAILS][id][RA.humanAction] = 'Approve Draft';
  _resetInboxCache();
  const done = (await call('GET', '/hq/api/inbox/queue', { cookie })).body;
  assert.deepEqual([done.items.length, done.noDraft.length, done.sending, done.caughtUp], [0, 0, 5, true]);
  const list = (await call('GET', '/hq/api/inbox?tab=handed', { cookie })).body;
  assert.match(list.rows[0].echoNote, /All replies/);
});

test('POST /inbox/:id/rewrite: Echo\'s own drafting job with the ask, dry run, nothing sent, bounded, refused when answered', { skip }, async () => {
  seed();
  const josh = await login('josh@dulcy.io');
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: {}, cookie: josh })).status, 400, 'say what to change');
  const r = await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: { quick: 'shorter' }, cookie: josh });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dryRun, true, 'dry run unless sean.draft is live');
  const jobs = (await db.query(`SELECT kind, record_id, input, dry_run FROM jobs`)).rows;
  assert.deepEqual(jobs, [{ kind: 'sean.draft', record_id: 'recTHREADQ0000001', input: { redo: 'recTHREADQ0000001', ask: 'Make it shorter: under 40 words, same next step.' }, dry_run: true }]);
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: { ask: 'offer Tuesday' }, cookie: josh })).status, 409, 'Echo is already on it');
  const t = (await call('GET', '/hq/api/inbox/recTHREADQ0000001', { cookie: josh })).body;
  assert.deepEqual([t.rewrite.busy, t.rewrite.last.by, t.rewrite.last.outcome, t.rewrite.left], [true, 'Josh (VA)', 'working', 4]);
  assert.equal(writes.filter((w) => w.table === EMAILS).length, 0, 'nothing pressed, nothing sent');
  // The stage finishes (dry run): the outcome shows next to the request.
  await db.query(`UPDATE jobs SET status = 'succeeded'`);
  await redoDone(db, 'recTHREADQ0000001', 'Not rewritten: dry run (sean.draft is not in LIVE_STAGES), Echo is not switched live', { ask: 'Make it shorter' });
  const t2 = (await call('GET', '/hq/api/inbox/recTHREADQ0000001', { cookie: josh })).body;
  assert.deepEqual([t2.rewrite.busy, t2.rewrite.last.outcome], [false, 'failed']);
  assert.match(t2.rewrite.last.note, /dry run/);
  // A follow-up goes to sean.followup; a reply someone already answered from our side can't be rewritten.
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000004/rewrite', { body: { ask: 'friendlier' }, cookie: josh })).status, 200);
  assert.equal((await db.query(`SELECT kind FROM jobs WHERE record_id = 'recTHREADQ0000004'`)).rows[0].kind, 'sean.followup');
  tables[EMAILS].recTHREADQ0000003[EF.lastSent] = 'Last Email Sent By Dulcy';
  const no = await call('POST', '/hq/api/inbox/recTHREADQ0000003/rewrite', { body: { ask: 'shorter' }, cookie: josh });
  assert.equal(no.status, 409); assert.match(no.body.error, /already answered/);
  // 5 a thread a day.
  for (let i = 0; i < 3; i++) { await db.query(`UPDATE jobs SET status = 'succeeded'`); assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: { ask: `try ${i}` }, cookie: josh })).status, 200); }
  await db.query(`UPDATE jobs SET status = 'succeeded'`);
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: { ask: 'again' }, cookie: josh })).status, 200);
  await db.query(`UPDATE jobs SET status = 'succeeded'`);
  const day = await call('POST', '/hq/api/inbox/recTHREADQ0000001/rewrite', { body: { ask: 'once more' }, cookie: josh });
  assert.equal(day.status, 429); assert.match(day.body.error, /5 per conversation per day/);
  // 30 per person per HOUR (Alex 2026-11-28), and the message says "per hour". Josh (a member) may rewrite.
  const before = (await call('GET', '/hq/api/inbox/recTHREADQ0000002', { cookie: josh })).body.rewrite;
  assert.deepEqual([before.perDay, before.perHour, before.leftThisHour], [5, 30, 24], 'Josh asked 6 times this hour');
  await db.query(`INSERT INTO hq_draft_events (email_record, kind, by_name, by_role) SELECT 'recOTHERTHREAD' || lpad(g::text, 3, '0'), 'rewrite_ask', 'Josh', 'member' FROM generate_series(1, 24) g`);
  const hour = await call('POST', '/hq/api/inbox/recTHREADQ0000002/rewrite', { body: { quick: 'shorter' }, cookie: josh });
  assert.equal(hour.status, 429); assert.match(hour.body.error, /30 per person per hour/);
  assert.equal((await call('GET', '/hq/api/inbox/recTHREADQ0000002', { cookie: josh })).body.rewrite.leftThisHour, 0);
  // An hour later the person may rewrite again.
  await db.query(`UPDATE hq_draft_events SET created_at = now() - interval '61 minutes' WHERE by_name = 'Josh'`);
  assert.equal((await call('POST', '/hq/api/inbox/recTHREADQ0000002/rewrite', { body: { quick: 'shorter' }, cookie: josh })).status, 200);
});

test('thread detail: versions, trail, who sent, settings that applied; Send records who; placeholders blocked on every send', { skip }, async () => {
  seed();
  tables[SETTINGS] = { recSET00000000001: { [SF.wsRec]: 'recWSACME00000001', [SF.wsName]: 'Acme Roofing', [SF.enabled]: true, [SF.handoff]: 'Disabled', [SF.defaultMode]: 'Approval Required', [SF.oooMode]: 'Approval Required', [SF.minConfidence]: 0.9, [SF.maxAuto]: 3, [SF.alwaysReview]: ['Cost Objection'], [SF.tone]: 'Warm', [SF.length]: 'Brief', [SF.calStatus]: 'Connected', [SF.calJson]: JSON.stringify({ connectionStatus: 'connected' }) } };
  tables[DECISIONS] = { recDECQ000000001A: { [DF.title]: 'Reply to Pat Prospect', [DF.status]: 'New', [DF.action]: 'Approve Reply', [DF.emailsRecord]: 'recTHREADQ0000001', [DF.agent]: 'Echo', [DF.fix]: tables[EMAILS].recTHREADQ0000001[RA.draft], _created: H(1.5) } };
  await recordDraftEvent(db, { rec: 'recTHREADQ0000001', kind: 'echo_draft', by: 'Echo', text: String(tables[EMAILS].recTHREADQ0000001[RA.draft]) });
  const cookie = await login();
  const t = (await call('GET', '/hq/api/inbox/recTHREADQ0000001', { cookie })).body;
  assert.equal(t.settings.rulesLine, 'Warm · Brief · Drafts only (sender not live) · Always a person: Cost Objection · Calendar connected (two real times)');
  assert.deepEqual([t.settings.echoConfidence, t.settings.minConfidence, t.settings.why], [72, 90, 'Approval Required for this client']);
  assert.equal(t.row.summary.said, 'Asked what it costs.');
  assert.equal(t.versions.length, 1);
  assert.deepEqual(t.trail.map((x: any) => x.what).sort(), ['Put it up for approval: Reply to Pat Prospect', 'Wrote a draft']);
  assert.deepEqual([t.lead.status, t.lead.lastSentBy], ['Interested', 'Prospect']);
  // A placeholder blocks the send even with no Decisions card (and nothing is pressed).
  tables[EMAILS].recTHREADQ0000003[RA.draft] = 'Hi Ola, here is [video link for Acme].';
  const bad = await call('POST', '/hq/api/inbox/recTHREADQ0000003', { body: { verdict: 'approve' }, cookie });
  assert.equal(bad.status, 422); assert.deepEqual(bad.body.placeholders, ['[video link for Acme]']);
  assert.equal(writes.filter((w) => w.table === EMAILS && w.id === 'recTHREADQ0000003').length, 0, 'nothing pressed');
  // Josh edits and sends: the Emails buttons are pressed (the engine sender sends), and the history says who.
  const josh = await login('josh@dulcy.io');
  const ok = await call('POST', '/hq/api/inbox/recTHREADQ0000001', { body: { verdict: 'edited', text: 'Hi Pat, it depends on volume. Tue 2pm?' }, cookie: josh });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(tables[EMAILS].recTHREADQ0000001[RA.humanAction], 'Send Edited Reply');
  assert.equal(tables[DECISIONS].recDECQ000000001A[DF.status], 'Approved');
  const ev = (await db.query(`SELECT kind, by_name, by_role, text FROM hq_draft_events WHERE email_record = 'recTHREADQ0000001' ORDER BY id`)).rows;
  assert.deepEqual(ev.map((x: any) => [x.kind, x.by_name, x.by_role]), [['echo_draft', 'Echo', ''], ['edit_sent', 'Josh', 'member']]);
  assert.equal(ev[1].text, 'Hi Pat, it depends on volume. Tue 2pm?');
  const after = (await call('GET', '/hq/api/inbox/recTHREADQ0000001', { cookie })).body;
  assert.deepEqual(after.versions.map((v: any) => [v.how, v.who]), [['echo', 'Echo'], ['edited', 'Josh (VA)']]);
  assert.equal(after.trail.filter((x: any) => /Sent an edited reply|Approved it/.test(x.what)).length, 1, 'one line for the send, not two');
  // Skip records who skipped.
  const sk = await call('POST', '/hq/api/inbox/recTHREADQ0000002', { body: { verdict: 'reject' }, cookie: josh });
  assert.equal(sk.status, 200);
  assert.equal((await db.query(`SELECT kind, by_name FROM hq_draft_events WHERE email_record = 'recTHREADQ0000002'`)).rows[0].kind, 'skipped');
});
