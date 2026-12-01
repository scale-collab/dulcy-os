// inbox.reconcile (Alex 2026-11-28: "we don't lose any conversations"): every EmailBison reply has its Airtable
// Emails row. Fake EmailBison (workspaces, switch, paged replies, 429s) + in-memory Airtable. Fake people only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { runOnce } from '../src/worker.js';
import { getJob } from '../src/queue.js';
import { createBisonClient } from '../src/providers/emailbison.js';
import { emailsRowFor, isBounce, looksBulk, maskEmail, reconcileBison, reconcileReplies, reconcileView, XE } from '../src/agents/reconcile.js';
import { EF, EMAILS } from '../src/agents/emailsFields.js';
import { routeEvent } from '../src/instant/hooks.js';
import { trigger } from '../src/instant/trigger.js';
import { agentsTick } from '../src/scheduler.js';
import { ACTIVITY } from '../src/activity.js';
import { memAirtable, serveAirtable, type MemAirtable, type Tables } from './fakes/airtableMem.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const KEY = 'bison-test-key';
/** 2026-12-01: each workspace's own key (the engine never switches workspaces). */
const ownKey = (team: number) => `own-key-ws${team}-test`;
const AT_KEY_WS2 = 'own-key-ws2-from-airtable-SECRET';
const WS = 'tblcjRBGJEWh5KgOt', CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const WS_REC = 'recWSACME00000002', CAMP_REC = 'recCAMP0000000501';
let db: Db;
let bison: { url: string; close: () => void; calls: string[]; replies: Record<number, any[]>; rateLimit: Record<number, number>; team: number;
  /** 2026-12-01: workspaces' own keys (key → workspace; never switched), who made each call, and another tool moving the shared key. */
  own: Record<string, number>; keyed: string[]; hijack: number };
let tables: Tables; let at: MemAirtable;

const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
function reply(id: number, lead: number, campaign: number | null, mins: number, over: Record<string, unknown> = {}) {
  return { id, uuid: `uuid-${id}`, folder: 'Inbox', subject: 'Re: quick idea', interested: false, automated_reply: false, text_body: `Reply ${id}`, html_body: '', date_received: minsAgo(mins), type: 'Tracked Reply',
    campaign_id: campaign, lead_id: lead, lead: { id: lead, first_name: 'Pat', last_name: `Test${lead}`, email: `pat${lead}@example.test`, company: `Example ${lead} Co`, custom_variables: [{ name: 'phone', value: '555-0100' }] },
    sender_email_id: 77, from_name: `Pat Test${lead}`, from_email_address: `pat${lead}@example.test`, primary_to_email_address: 'sender@dulcy-mail.test', ...over };
}
function seed() {
  const fillers = [30, 31, 32, 33, 34].map((l, i) => reply(2000 + i, l, 501, 100 + i));
  bison.replies = {
    2: [
      reply(1008, 18, 501, 2), // too new: left to the n8n intake
      reply(1001, 11, 501, 60, { interested: true, text_body: 'Yes, tell me more.' }), // missing → created (Interested)
      reply(1002, 12, 501, 70), // captured (row has this reply id)
      reply(1003, 13, 501, 80, { text_body: 'Following up on my question.' }), // behind (row has an older reply)
      reply(1004, 14, 501, 81, { type: 'Bounced', subject: 'Delivery Status Notification (Failure)' }), // bounce: ignored
      reply(1005, 15, 501, 82, { automated_reply: true, text_body: 'I am out of the office.' }), // automatic: skipped
      reply(1006, 16, null, 83), // untracked: unmatched
      reply(1007, 17, 777, 84), // campaign not in Airtable: unmatched
      reply(1009, 19, 501, 85, { text_body: 'Weekly digest. You are receiving this email because you subscribed to our newsletter.' }), // bulk: skipped
      reply(1010, 11, 501, 90), // the same conversation as 1001, older
      reply(1011, 20, 501, 95, { text_body: 'Please remove me from your list.' }), // missing → created (Not Interested)
      ...fillers,
      reply(1099, 40, 501, 60 * 24 * 10), // 10 days old: outside the window
      ...Array.from({ length: 20 }, (_, i) => reply(3000 + i, 60 + i, 501, 60 * 24 * 11)),
    ],
    9: [reply(5001, 50, 501, 120, { interested: true })], // workspace 9 is not in Workspace IDs: unmatched
  };
  tables = {
    [WS]: { [WS_REC]: { Name: 'Acme Test', Status: 'Active', ID: 2, fld48x6Yg3v6RP30W: 'Acme Test' } },
    [CAMPAIGNS]: { [CAMP_REC]: { fldxSETE3D66RyWRH: '501', fldSsb4QjS9UyvKhj: '[Acme] Test campaign' } },
    [EMAILS]: {
      recEMAIL000000012: { [EF.workspace]: '2', [XE.leadId]: 12, [XE.campaignId]: '501', [EF.replyId]: '1002', [EF.latestReplyAt]: minsAgo(65) },
      recEMAIL000000013: { [EF.workspace]: '2', [XE.leadId]: 13, [XE.campaignId]: '501', [EF.replyId]: '900', [EF.latestReplyAt]: minsAgo(60 * 72) },
      ...Object.fromEntries(fillers.map((r) => [`recEMAIL0000000${r.lead_id}`, { [EF.workspace]: '2', [XE.leadId]: r.lead_id, [XE.campaignId]: '501', [EF.replyId]: String(r.id), [EF.latestReplyAt]: minsAgo(50) }])),
    },
    [ACTIVITY]: {},
  };
  at = memAirtable(tables);
}

before(async () => {
  bison = { url: '', close: () => undefined, calls: [], replies: {}, rateLimit: {}, team: 0, own: {}, keyed: [], hijack: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const ownTeam = Object.prototype.hasOwnProperty.call(bison.own, token) ? bison.own[token] : undefined;
    if (token !== KEY && ownTeam === undefined) return send(401, { message: 'no' });
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      bison.calls.push(`${req.method} ${u.pathname}${u.search}`);
      bison.keyed.push(`${ownTeam !== undefined ? `own:${ownTeam}` : 'shared'} ${req.method} ${u.pathname}`);
      if (u.pathname === '/api/workspaces' && req.method === 'GET') return send(200, { data: [{ id: 2, name: 'Acme Test' }, { id: 9, name: 'Unknown WS' }] });
      // The engine must never switch workspaces: a switch call fails here and is counted in bison.calls.
      if (u.pathname.includes('switch-workspace')) return send(500, { message: 'TEST FAKE: switch-workspace must never be called' });
      void body;
      if (u.pathname === '/api/replies' && req.method === 'GET') {
        // hijack: another tool (n8n, Make) moves the shared key right after our switch: the read answers from that workspace, no error.
        const team = ownTeam ?? (bison.hijack || bison.team);
        if ((bison.rateLimit[team] ?? 0) > 0) { bison.rateLimit[team]--; return send(429, { message: 'Too Many Attempts.' }); }
        const all = (bison.replies[team] ?? []).filter((r) => u.searchParams.get('folder') !== 'inbox' || r.folder === 'Inbox');
        const page = Number(u.searchParams.get('page') ?? 1), per = 15, last = Math.max(1, Math.ceil(all.length / per));
        return send(200, { data: all.slice((page - 1) * per, page * per), meta: { current_page: page, last_page: last, per_page: per, total: all.length } });
      }
      return send(404, { message: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  bison.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  bison.close = () => server.close();
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { bison.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  seed(); bison.calls = []; bison.rateLimit = {}; bison.own = { [ownKey(2)]: 2, [ownKey(9)]: 9, [AT_KEY_WS2]: 2 }; bison.keyed = []; bison.hijack = 0;
  if (!skip) await db.query('TRUNCATE inbox_reconcile_items, inbox_reconcile_runs, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
});

const sleeps: number[] = [];
/** A fake of the untracked filter (the n8n intake's classifier): "buy now" = spam, "tell me more" = interested, else not sure. */
const classified: number[] = [];
const fakeClassify = async (r: any) => {
  classified.push(Number(r.id));
  const t = String(r.text_body ?? '');
  return /buy now|limited offer/i.test(t) ? 'Spam' as const : /tell me more|interested/i.test(t) ? 'Interested' as const : 'Not Sure' as const;
};
function deps(over: Partial<Parameters<typeof reconcileReplies>[1]> = {}) {
  return {
    at,
    workspaces: () => createBisonClient({ apiKey: KEY, baseUrl: bison.url }).listWorkspaces(),
    bison: (teamId: number) => createBisonClient({ apiKey: ownKey(teamId), baseUrl: bison.url, teamId, ownKey: true }),
    sleep: async (ms: number) => { sleeps.push(ms); },
    classify: fakeClassify,
    ...over,
  };
}

test('pure: the created row has the n8n intake fields; bounces and bulk mail are recognised; emails masked', () => {
  const r = reply(1001, 11, 501, 60, { interested: true });
  const f = emailsRowFor(r, { teamId: 2, wsRec: WS_REC }, { rec: CAMP_REC, name: '[Acme] Test campaign' });
  assert.equal(f[EF.leadStatus], 'Interested');
  assert.equal(f[EF.stage], 'New Interested');
  assert.equal(f[EF.lastSent], 'Last Email Sent By Prospect');
  assert.equal(f[EF.workspace], '2');
  assert.equal(f[XE.leadId], 11);
  assert.equal(f[XE.campaignId], '501');
  assert.equal(f[EF.replyId], '1001');
  assert.equal(f[EF.replyUuid], 'uuid-1001');
  assert.equal(f[XE.esp], 'Bison');
  assert.deepEqual(f[XE.campaignLink], [CAMP_REC]);
  assert.deepEqual(f[XE.clients], [WS_REC]);
  assert.equal(f[EF.campaign], '[Acme] Test campaign');
  assert.equal(f[EF.phone], '555-0100');
  const no = emailsRowFor(reply(1, 1, 501, 60, { text_body: 'Please remove me.' }), { teamId: 2, wsRec: WS_REC }, { rec: CAMP_REC, name: 'x' });
  assert.equal(no[EF.leadStatus], 'Not Interested');
  assert.equal(no[EF.stage], undefined, 'only interested replies start in New Interested');
  const unsure = emailsRowFor(reply(1, 1, 501, 60, { text_body: 'Who is this?' }), { teamId: 2, wsRec: WS_REC }, { rec: CAMP_REC, name: 'x' });
  assert.equal(unsure[EF.leadStatus], undefined, 'no status, like the n8n "Not Sure" path');
  assert.ok(isBounce({ type: 'Bounced' }) && isBounce({ subject: 'Delivery Status Notification (Failure)' }) && isBounce({ from_name: 'Mail Delivery Subsystem' }));
  assert.ok(!isBounce(reply(1, 1, 501, 1)));
  assert.ok(looksBulk({ text_body: 'You are receiving this email because you subscribed to our newsletter.' }));
  assert.ok(looksBulk({ headers: { 'List-Unsubscribe': '<mailto:x>' } }));
  assert.ok(!looksBulk(reply(1, 1, 501, 1)));
  assert.equal(maskEmail('Pat.Test@Example.test'), 'p***@example.test');
});

test('dry run: counts captured / missing / behind / unmatched / skipped; writes nothing to Airtable', { skip }, async () => {
  const r = await reconcileReplies(db, deps(), { live: false, paceMs: 0 });
  assert.deepEqual({ ws: r.workspaces, checked: r.checked, conv: r.conversations, captured: r.captured, missing: r.missing, behind: r.behind, unmatched: r.unmatched, skipped: r.skipped, tooNew: r.tooNew, created: r.created, updated: r.updated },
    { ws: 2, checked: 15, conv: 14, captured: 6, missing: 3, behind: 1, unmatched: 2, skipped: 2, tooNew: 1, created: 0, updated: 0 });
  assert.ok(!at.calls.some((c) => c.startsWith('create') || c.startsWith('update')), 'nothing written');
  // Alex 2026-11-28: the untracked reply to a known client is not Unsorted any more (it would be written after the filter).
  assert.deepEqual(r.unmatchedList.map((u) => u.why).sort(), ['campaign 777 is not in the campaign records', 'workspace 9 (Unknown WS) is not in the client records (Workspaces)']);
  assert.equal(classified.length, 0, 'a dry run never calls the filter (no Claude)');
  assert.ok(r.unmatchedList.every((u) => !/pat\d+@example/.test(u.from)), 'emails are masked in the list');
  // Bounded pages: the window ends on page 2, page 3 is never read.
  assert.ok(bison.calls.some((c) => c.includes('page=2')) && !bison.calls.some((c) => c.includes('page=3')));
  const items = (await db.query(`SELECT status, count(*)::int AS n FROM inbox_reconcile_items GROUP BY status ORDER BY status`)).rows;
  assert.deepEqual(Object.fromEntries(items.map((x) => [x.status, x.n])), { skipped: 2, unmatched: 2, would_create: 3, would_update: 1 });
});

test('live: missing rows created like the n8n intake, the behind row updated; a second run writes nothing', { skip }, async () => {
  const r = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(r.created, 3, 'two campaign replies + the untracked one (known client)'); assert.equal(r.updated, 1);
  const rows = Object.values(tables[EMAILS]);
  const lead11 = rows.filter((x) => x[XE.leadId] === 11);
  assert.equal(lead11.length, 1, 'one row per conversation');
  assert.equal(lead11[0][EF.replyId], '1001', 'the newest reply of the conversation');
  assert.equal(lead11[0][EF.leadStatus], 'Interested');
  assert.equal(rows.find((x) => x[XE.leadId] === 20)![EF.leadStatus], 'Not Interested');
  const behind = tables[EMAILS].recEMAIL000000013;
  assert.equal(behind[EF.replyId], '1003'); assert.equal(behind[EF.latestReply], 'Following up on my question.'); assert.equal(behind[EF.lastSent], 'Last Email Sent By Prospect');
  assert.ok(!rows.some((x) => [15, 16, 17, 19, 50].includes(Number(x[XE.leadId]))), 'automatic, bulk and unmatched replies get no row');
  // The fake sets Latest Reply Time the way Airtable does (last modified) for the next run.
  for (const x of Object.values(tables[EMAILS])) if (['1001', '1011', '1003', '1006'].includes(String(x[EF.replyId]))) x[EF.latestReplyAt] = new Date().toISOString();
  at.calls.length = 0;
  const again = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(again.created, 0); assert.equal(again.updated, 0); assert.equal(again.missing, 0); assert.equal(again.behind, 0);
  assert.equal(again.unmatched, 2, 'still listed while they are unmatched');
  assert.ok(!at.calls.some((c) => c.startsWith('create') || c.startsWith('update')));
});

test('never twice: a conversation already recovered is not created again even if Airtable has not shown the row yet', { skip }, async () => {
  await db.query(`INSERT INTO inbox_reconcile_items (conv_key, team_id, reply_id, status) VALUES ('2:11:501', 2, 1001, 'created')`);
  const r = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(r.created, 2, 'only lead 20 and the untracked reply');
  assert.equal(Object.values(tables[EMAILS]).filter((x) => x[XE.leadId] === 11).length, 0);
});

test('untracked replies (Alex 2026-11-28): known client → written as "Untracked Reply" after the existing filter; spam, automatic and bulk never written; no client = unmatched; never judged twice', { skip }, async () => {
  classified.length = 0;
  const loose = (id: number, mins: number, over: Record<string, unknown>) => reply(id, 0, null, mins, { lead_id: null, lead: null, ...over });
  bison.replies = {
    2: [
      loose(7001, 60, { from_name: 'Cara Colleague', from_email_address: 'cara@forward-example.test', text_body: 'Pat forwarded me your note. Tell me more about how it works.' }),
      loose(7002, 61, { from_name: 'Promo Bot', from_email_address: 'deals@promo-example.test', text_body: 'Limited offer: buy now and save 50%' }),
      loose(7003, 62, { from_email_address: 'away@ooo-example.test', automated_reply: true, text_body: 'I am away until Monday.' }),
      loose(7004, 63, { from_email_address: 'news@letter-example.test', text_body: 'You are receiving this email because you subscribed to our newsletter.' }),
      loose(7005, 64, { from_name: 'Sam Unsure', from_email_address: 'sam@who-example.test', text_body: 'Who is this?' }),
    ],
    9: [loose(7100, 65, { from_email_address: 'x@unknown-example.test', text_body: 'Tell me more' })],
  };
  tables[EMAILS] = {};
  const r = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  const rows = Object.values(tables[EMAILS]);
  assert.equal(rows.length, 2, 'the interested and the not-sure reply');
  const cara = rows.find((x) => x[EF.leadEmail] === 'cara@forward-example.test')!;
  assert.deepEqual([cara[EF.campaign], cara[EF.leadStatus], cara[EF.stage], cara[EF.workspace], cara[EF.lastSent], cara[EF.replyId]], ['Untracked Reply', 'Interested', 'New Interested', '2', 'Last Email Sent By Prospect', '7001']);
  assert.deepEqual(cara[XE.clients], [WS_REC], 'the client is known: it goes to the Inbox, not Unsorted');
  assert.equal(rows.find((x) => x[EF.leadEmail] === 'sam@who-example.test')![EF.leadStatus], undefined, 'not sure: no status, like the n8n intake');
  assert.deepEqual(classified.sort(), [7001, 7002, 7005], 'automatic and bulk mail are filtered before the classifier');
  assert.equal(r.created, 2); assert.equal(r.skipped, 3, 'spam, automatic, bulk');
  assert.equal(r.unmatched, 1); assert.match(r.unmatchedList[0].why, /workspace 9/);
  const items = (await db.query(`SELECT conv_key, status, why FROM inbox_reconcile_items`)).rows;
  assert.ok(items.every((x) => !String(x.conv_key).includes('@') && !String(x.why).includes('@')), 'no email in the engine database');
  assert.ok(items.some((x) => x.status === 'skipped' && /spam/.test(String(x.why))));
  // Next run: nothing written again, and the spam is not judged again (no second call).
  classified.length = 0;
  for (const x of Object.values(tables[EMAILS])) x[EF.latestReplyAt] = minsAgo(55);
  const again = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(again.created, 0); assert.equal(again.missing, 0);
  assert.deepEqual(classified, [], 'nothing classified twice');
  // Cara writes again: her row is behind and gets the newest message; an auto-reply from her later would not.
  bison.replies[2].unshift(loose(7006, 30, { from_name: 'Cara Colleague', from_email_address: 'cara@forward-example.test', text_body: 'Can we talk Tuesday?' }));
  const third = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(third.updated, 1); assert.equal(third.created, 0);
  assert.deepEqual([cara[EF.replyId], cara[EF.latestReply]], ['7006', 'Can we talk Tuesday?']);
  assert.equal(Object.values(tables[EMAILS]).length, 2, 'one row per untracked sender');
});

test('untracked replies: no filter available (no Claude key, live) → listed for a person, never written unfiltered', { skip }, async () => {
  const r = await reconcileReplies(db, deps({ classify: undefined }), { live: true, paceMs: 0 });
  assert.equal(r.created, 2, 'only the campaign replies');
  assert.ok(r.unmatchedList.some((u) => /untracked filter is not available/.test(u.why)));
});

test('rate limits: one 429 waits and retries the page; two 429s skip only that workspace; reads are paced', { skip }, async () => {
  sleeps.length = 0;
  bison.rateLimit = { 2: 1 };
  const r = await reconcileReplies(db, deps(), { live: false, paceMs: 250, backoffMs: 5000 });
  assert.equal(r.failed.length, 0);
  assert.equal(r.missing, 3);
  assert.ok(sleeps.includes(5000), 'backed off after the 429');
  assert.ok(sleeps.includes(250), 'paced between pages');
  bison.rateLimit = { 2: 2 };
  const s = await reconcileReplies(db, deps(), { live: false, paceMs: 0, backoffMs: 1 });
  assert.equal(s.failed.length, 1); assert.match(s.failed[0], /Acme Test \(2\).*rate limited/);
  assert.equal(s.unmatched, 1, 'workspace 9 still checked');
});

test('caps: at most maxWrites rows written a run; the rest wait for the next run', { skip }, async () => {
  const r = await reconcileReplies(db, deps(), { live: true, paceMs: 0, maxWrites: 1 });
  assert.equal(r.created, 1); assert.equal(r.capped, 2);
  assert.match(r.message, /left for the next run/);
});

test('one workspace (webhook run): only that workspace is read', { skip }, async () => {
  const r = await reconcileReplies(db, deps(), { live: false, paceMs: 0, onlyTeamId: 9 });
  assert.equal(r.workspaces, 1); assert.equal(r.unmatched, 1); assert.equal(r.missing, 0);
  assert.equal(bison.calls.filter((c) => c.startsWith('GET /api/replies')).length, 1, 'one page of workspace 9 only');
  assert.ok(bison.keyed.includes('own:9 GET /api/replies'), 'read with workspace 9\'s own key');
  assert.equal(bison.calls.filter((c) => c.includes('switch')).length, 0);
});

test('2026-11-30 leak: a reply whose campaign is another workspace\'s client (the shared key was switched mid-read) is never written', { skip }, async () => {
  // Campaign 501's Client link is not a Workspace IDs record of workspace 2.
  (tables[CAMPAIGNS][CAMP_REC] as Record<string, unknown>).fldl5bZ644djPsBmN = ['recWSOTHER0000099'];
  const r = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.equal(Object.values(tables[EMAILS]).filter((f) => (f as Record<string, unknown>)[XE.campaignId] === '501' && ['1001', '1011'].includes(String((f as Record<string, unknown>)[EF.replyId]))).length, 0, 'nothing written for the wrong client');
  assert.ok(r.unmatchedList.some((u) => /belongs to another workspace's client/.test(u.why)));
  // Linked to this workspace's own record: written as before.
  (tables[CAMPAIGNS][CAMP_REC] as Record<string, unknown>).fldl5bZ644djPsBmN = [WS_REC];
  await db.query('TRUNCATE inbox_reconcile_items RESTART IDENTITY CASCADE');
  const ok = await reconcileReplies(db, deps(), { live: true, paceMs: 0 });
  assert.ok(ok.created > 0);
});

test('2026-12-01 own key: workspace 2 read with its own key; workspace 9 (no own key) skipped and said once; never a switch', { skip }, async () => {
  const OWN = 'own-key-ws2-abcdef';
  bison.own = { [OWN]: 2 };
  bison.hijack = 9; // a shared-key read would answer from workspace 9 (n8n moving the key): never used any more
  const keys = { emailBisonKeys: { dulcy: KEY, ws2: OWN }, emailBisonBaseUrl: bison.url, bounceCheckKey: 'dulcy' };
  const r = await reconcileReplies(db, deps(reconcileBison(keys)), { live: true, paceMs: 0 });
  assert.equal(bison.calls.filter((c) => c.includes('switch')).length, 0, 'no switch-workspace call');
  assert.ok(bison.keyed.filter((k) => k === 'own:2 GET /api/replies').length >= 1, 'workspace 2 read with its own key');
  assert.deepEqual(bison.keyed.filter((k) => k.startsWith('shared')), ['shared GET /api/workspaces'], 'the shared key only lists workspaces');
  assert.equal(r.workspaces, 1); assert.equal(r.noKeySkipped, 1);
  assert.equal(r.message.match(/skipped 1 workspace with no own key/g)?.length, 1);
  assert.equal(r.created, 3, 'workspace 2\'s own replies recovered (2 missing + 1 untracked)');
  const rows = Object.values(tables[EMAILS]) as Record<string, unknown>[];
  assert.ok(rows.some((f) => f[EF.replyId] === '1001' && f[EF.workspace] === '2'));
  assert.equal(rows.filter((f) => f[EF.replyId] === '5001').length, 0, 'workspace 9\'s reply is never filed under workspace 2');
  assert.ok(!JSON.stringify(r).includes(OWN), 'the key is in no result, message or problem line');
});

test('2026-12-01 no own key anywhere (and no Airtable): every workspace skipped, nothing read, no switch', { skip }, async () => {
  const keys = { emailBisonKeys: { dulcy: KEY, ws77: 'own-key-of-another-ws' }, emailBisonBaseUrl: bison.url, bounceCheckKey: 'dulcy' };
  const r = await reconcileReplies(db, deps(reconcileBison(keys)), { live: false, paceMs: 0 });
  assert.equal(r.workspaces, 0); assert.equal(r.noKeySkipped, 2);
  assert.match(r.message, /skipped 2 workspaces with no own key/);
  assert.equal(bison.calls.filter((c) => c.startsWith('GET /api/replies') || c.includes('switch')).length, 0);
});

function cfg(atUrl: string, over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    // Workspace 9: its env key. Workspace 2: no env key, so its key comes from Airtable (Workspace IDs → "EmailBison API").
    emailBisonKeys: { dulcy: KEY, ws9: ownKey(9) }, emailBisonBaseUrl: bison.url, airtableApiKey: 'at', airtableBaseUrl: atUrl, reconcilePaceMs: 0, dryRun: true, liveStages: [], ...over };
}
async function settle(conf: Config, id: number) {
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
  throw new Error('job did not settle');
}

test('stage: dry run until inbox.reconcile is in LIVE_STAGES; runs + Activity Log + HQ numbers (workspace 2 via its Airtable key)', { skip }, async () => {
  (tables[WS][WS_REC] as Record<string, unknown>).fld6bFQolVFg4Ub3N = AT_KEY_WS2;
  const srv = await serveAirtable(at);
  try {
    const { enqueue } = await import('../src/queue.js');
    const dry = await enqueue(db, { kind: 'inbox.reconcile', recordId: 'inbox-reconcile', input: {}, dryRun: true, maxAttempts: 2, deadlineMs: 60_000 });
    const j = await settle(cfg(srv.url), Number(dry.job.id));
    assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
    assert.equal(j.result.dryRun, true); assert.equal(j.result.missing, 3, 'the untracked reply to a known client counts as missing'); assert.equal(j.result.created, 0);
    let view = await reconcileView(db, { dryRun: true, liveStages: [] });
    assert.equal(view.live, false); assert.match(view.line, /dry run/); assert.equal(view.unmatched.length, 2); assert.equal(view.lastRun!.dryRun, true);
    assert.equal(Object.values(tables[ACTIVITY]).length, 1, 'a run that found something is logged');
    const live = cfg(srv.url, { liveStages: ['inbox.reconcile'] });
    const lj = await enqueue(db, { kind: 'inbox.reconcile', recordId: 'inbox-reconcile', input: {}, dryRun: false, maxAttempts: 2, deadlineMs: 60_000 });
    const l = await settle(live, Number(lj.job.id));
    assert.equal(l.status, 'succeeded', JSON.stringify(l.error));
    assert.equal(l.result.created, 2); assert.equal(l.result.updated, 1);
    view = await reconcileView(db, { dryRun: true, liveStages: ['inbox.reconcile'] });
    assert.equal(view.recoveredToday, 2); assert.equal(view.updatedToday, 1); assert.equal(view.line, '2 replies recovered today');
    assert.equal(view.recovered.length, 3); assert.ok(view.recovered.every((x) => /\*\*\*@/.test(x.from)));
    const runs = (await db.query(`SELECT dry_run, created FROM inbox_reconcile_runs ORDER BY id`)).rows;
    assert.deepEqual(runs.map((x) => [x.dry_run, x.created]), [[true, 0], [false, 2]]);
    // The Airtable key was used for workspace 2, never a switch, and it is nowhere in jobs, steps, events or Airtable writes.
    assert.ok(bison.keyed.includes('own:2 GET /api/replies'));
    assert.equal(bison.calls.filter((c) => c.includes('switch')).length, 0);
    const stored = JSON.stringify([(await db.query('SELECT * FROM jobs')).rows, (await db.query('SELECT * FROM steps')).rows, (await db.query('SELECT * FROM events')).rows, (await db.query('SELECT * FROM inbox_reconcile_runs')).rows, (await db.query('SELECT * FROM inbox_reconcile_items')).rows, tables[EMAILS], tables[ACTIVITY]]);
    assert.ok(!stored.includes(AT_KEY_WS2), 'the Airtable key is stored nowhere');
  } finally { srv.close(); }
});

test('event-driven: an EmailBison reply webhook queues that workspace\'s check, 15 minutes later, once per burst; hourly sweep for all', { skip }, async () => {
  const c = cfg('http://127.0.0.1:1');
  const r = routeEvent('emailbison', { event: { type: 'lead_replied', workspace_id: 2, workspace_name: 'Acme Test' }, data: {} }, {}, c);
  const job = r.jobs.find((j) => j.kind === 'inbox.reconcile');
  assert.ok(job); assert.deepEqual(job!.input, { teamId: 2 }); assert.equal(job!.recordId, 'inbox-reconcile:2');
  assert.equal(await trigger(db, c, job!), 'queued');
  assert.equal(await trigger(db, c, job!), 'coalesced', 'a burst is one check');
  const q = (await db.query(`SELECT run_after > now() + interval '14 minutes' AS later, input FROM jobs WHERE kind='inbox.reconcile'`)).rows;
  assert.equal(q.length, 1); assert.equal(q[0].later, true); assert.deepEqual(q[0].input, { teamId: 2 });
  // Off without the EmailBison key, or with INBOX_RECONCILE=off.
  assert.equal(routeEvent('emailbison', { event: { type: 'lead_replied', workspace_id: 2 } }, {}, { ...c, reconcileOn: false }).jobs.filter((j) => j.kind === 'inbox.reconcile').length, 0);
  await agentsTick(db, c);
  const sweep = (await db.query(`SELECT record_id, input FROM jobs WHERE kind='inbox.reconcile' AND record_id='inbox-reconcile'`)).rows;
  assert.equal(sweep.length, 1); assert.deepEqual(sweep[0].input, {});
});
