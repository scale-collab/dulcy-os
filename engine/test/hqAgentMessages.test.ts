// Where Alex hears about things (Alex 2026-11-30): agents message him in HQ chat (unread, batched pushes, presence,
// quiet hours), notification switches per person with role defaults, Riley's n8n error alerts and health, Echo / Cole
// telling him about replies and Close messages with a draft, and the Slack switches. Nothing real is sent: the push
// sender, Close and the drafter are fakes.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, slackOffGroups, slackSwitch, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import type { ChatModel } from '../src/hq/chat.js';
import { DEFAULT_SETTINGS, MEMBER_DEFAULTS, flushPush, notify, saveSubscription, settingsFrom, type PushSender } from '../src/hq/push.js';
import { _resetPresence, inHq, reportPresence } from '../src/hq/presence.js';
import { decisionEvent } from '../src/hq/pushWatch.js';
import { AGENT_MSG_LIMITS, agentMessage, agentPushText, flushAgentPushes, markThreadRead, unreadCounts } from '../src/hq/agentMessages.js';
import { RILEY_WATCH, alertN8nErrors, alertText, groupN8n, needsAlex, rileyHealthCheck, rileyWatchStatus, shortCause } from '../src/agents/rileyAlerts.js';
import type { Found } from '../src/agents/riley.js';
import { replyMessage, tellAlexAboutReply, tellerFor } from '../src/agents/echoTellsAlex.js';
import { DULCY_WS } from '../src/hq/salesInsights.js';
import { closeInboundWatch, inboundMessage, isInbound } from '../src/hq/agentWatch.js';
import type { CloseActivity, CloseClient, CloseOpportunity } from '../src/providers/close.js';
import { alertUrl } from '../src/log.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let sent: { endpoint: string; payload: any }[];
const sender: PushSender = async (target, payload) => { sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201 }; };
let seen: any[][];
const model: ChatModel = async (_s, _v, messages) => { seen.push(messages); return { content: [{ type: 'text', text: 'Noted. Sources: HQ chat' }], stop_reason: 'end_turn' }; };
const at = { async list() { return []; }, async get() { return null; }, async create() { throw new Error('no writes'); }, async update() { throw new Error('no writes'); } };

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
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
function browserSub(endpoint: string) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}
const APPLE = 'https://web.push.apple.com/owner-phone';
const FCM = 'https://fcm.googleapis.com/fcm/send/member-desktop';
let owner: { id: number; role: 'owner' }, member: { id: number; role: 'member' };
const T0 = new Date('2026-11-30T17:00:00.000Z'); // 12:00 New York
const plus = (ms: number) => new Date(T0.getTime() + ms);
const awake = async () => false;

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqagentmsg-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, chatModel: model, webDir, pushSender: sender });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  sent = []; seen = []; _resetPresence();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_chat_threads, hq_chat_messages, hq_agent_msg_push, hq_riley_n8n_groups, hq_push_log, hq_push_settings, hq_push_subscriptions, hq_push_watch, hq_push_seen, hq_card_links, jobs RESTART IDENTITY CASCADE');
  await db.query('DELETE FROM hq_urgent_settings');
  await upsertUser(db, OWNER, 'owner', PW, 'Owner');
  await upsertUser(db, MEMBER, 'member', PW, 'Josh');
  owner = { id: Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id), role: 'owner' as const };
  member = { id: Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [MEMBER])).rows[0].id), role: 'member' as const };
});
const devices = async () => { await saveSubscription(db, owner, browserSub(APPLE), 'iPhone'); await saveSubscription(db, member, browserSub(FCM), 'Windows Chrome'); };
const logRows = async (uid: number) => (await db.query(`SELECT type, title, body, url, status FROM hq_push_log WHERE user_id=$1 ORDER BY id`, [uid])).rows;

// ---------- pure ----------
test('settings: owner gets everything but replies, member replies only; a NULL column is the role default', () => {
  assert.equal(DEFAULT_SETTINGS.reply, false);
  assert.ok(Object.entries(DEFAULT_SETTINGS).every(([k, v]) => k === 'reply' || v === true));
  assert.deepEqual(Object.entries(MEMBER_DEFAULTS).filter(([, v]) => v).map(([k]) => k), ['reply']);
  assert.equal(settingsFrom('owner', { on_reply: null, on_client: null }).client, true);
  assert.equal(settingsFrom('member', { on_decision: true }).decision, true, 'a chosen switch wins');
  assert.equal(settingsFrom('member', null).agent, false);
  // A reply draft card is a "reply" push; every other card stays a "decision".
  assert.equal(decisionEvent({ id: 'recAAAAAAAAAAAAAA', title: 'Reply to Jane', agent: 'Echo', client: 'Acme', pile: 'Replies', issue: '' }).type, 'reply');
  assert.equal(decisionEvent({ id: 'recAAAAAAAAAAAAAB', title: 'Fix', agent: 'Riley', client: '', pile: 'Fixes' as any, issue: '' }).type, 'decision');
});

test('agent push text: one message is the agent and its line; several are "Cole: 3 new"', () => {
  assert.deepEqual(agentPushText('Cole', ['**Nick** emailed in Close.']), { title: 'Cole', body: 'Nick emailed in Close.' });
  assert.deepEqual(agentPushText('Cole', ['a', 'b', 'Latest [link](#/x)']), { title: 'Cole: 3 new', body: 'Latest link' });
});

test('presence: a visible HQ tab with no chat counts as "in HQ"; hidden or old does not', () => {
  const t = 1_000_000;
  assert.equal(inHq(9, t), false);
  assert.equal(reportPresence(9, { tab: 'tab-aaaaaaaa', visible: true, views: [] }, t), null);
  assert.equal(inHq(9, t + 1000), true);
  assert.equal(inHq(9, t + 46_000), false, 'older than 45 s');
  reportPresence(9, { tab: 'tab-aaaaaaaa', visible: false, views: [] }, t);
  assert.equal(inHq(9, t), false, 'hidden');
});

test('Riley: errors grouped by workflow + text, short cause, "needs you" for logins and quotas', () => {
  const f = (wf: string, error: string, id: string, atIso = '2026-11-30T16:00:00.000Z'): Found => ({ source: 'n8n', where: `${wf} › HTTP Request`, title: `n8n: ${wf} failed`, error, details: { executionIds: [id] }, key: `n8n:${id}`, at: atIso });
  const g = groupN8n([f('Reply intake', 'Request failed with status code 500. The service was down', '1'), f('Reply intake', 'Request failed with status code 502. The service was down', '2'), f('Bounce tracker', '401 Unauthorized: credentials expired', '3'), { ...f('x', 'y', '4'), source: 'Engine' }]);
  assert.equal(g.length, 2, 'numbers stripped: one group for 500 and 502; engine jobs are not n8n');
  const intake = g.find((x) => x.workflow === 'Reply intake')!;
  assert.equal(intake.runs, 2);
  assert.deepEqual(intake.executions, ['1', '2']);
  assert.equal(intake.cause, 'Request failed with status code 500');
  assert.equal(g.find((x) => x.workflow === 'Bounce tracker')!.needsAlex, true);
  assert.equal(needsAlex('Cannot read properties of undefined'), false);
  assert.match(shortCause('NodeApiError: Bad request - please check your parameters. More text here'), /^Bad request - please check your parameters$/);
  assert.match(shortCause('token=sk-abc123secretsecret leaked for jane@acme.com'), /\[redacted\]/);
  assert.match(alertText({ workflow: 'Reply intake', cause: 'Timeout', needsAlex: false, runs: 3 }), /^n8n: \*\*Reply intake\*\* failed: Timeout\. \(3 runs\) I'm on it/);
  assert.match(alertText({ workflow: 'Bounce tracker', cause: '401', needsAlex: true, runs: 1 }), /Needs you:/);
});

test('Echo: the reply message has who, what they said, what is needed and the draft; Dulcy\'s own prospects are Cole\'s', () => {
  const m = replyMessage({ emailsRec: 'recEEEEEEEEEEEEEE', replyAt: 't', who: 'Nick at ProTech', client: 'Dulcy', campaign: 'Q4 HVAC', latest: 'Can we change one thing in the contract before signing?\n\nOn Mon, Alex wrote:\n> old', theySaid: 'Wants a change before signing', action: 'ask_alex', question: 'Can the term be 3 months instead of 6?', draft: 'Hi Nick, happy to look at it.', ready: false, decisionId: 'recDDDDDDDDDDDDDD', wsRec: DULCY_WS });
  assert.match(m, /^\*\*Nick at ProTech\*\* \(Dulcy campaign "Q4 HVAC"\) replied:/);
  assert.match(m, /> Can we change one thing in the contract before signing\?/);
  assert.doesNotMatch(m, /old/, 'the quoted thread is cut');
  assert.match(m, /\*\*Needs you:\*\* Can the term be 3 months instead of 6\?/);
  assert.match(m, /nothing is sent until you approve it in the card below/);
  assert.equal(tellerFor(DULCY_WS, DULCY_WS), 'Cole');
  assert.equal(tellerFor('recOTHERxxxxxxxxx', DULCY_WS), 'Echo');
});

test('Close inbound: incoming email / SMS / call only; the message has the deal and the draft', () => {
  const a = (x: Partial<CloseActivity>): CloseActivity => ({ id: 'acti_1', type: 'SMS', at: '2026-11-30T16:00:00Z', direction: 'incoming', subject: '', text: 'Can we start Monday?', status: '', disposition: '', durationSec: null, userName: '', ...x });
  assert.equal(isInbound(a({})), true);
  assert.equal(isInbound(a({ direction: 'outgoing' })), false);
  assert.equal(isInbound(a({ type: 'Email', status: 'draft' })), false);
  assert.equal(isInbound(a({ type: 'Note' })), false);
  const m = inboundMessage({ leadName: 'ProTech', contactName: 'Nick', status: 'Contract sent', value: 2000, valuePeriod: 'monthly' }, a({}), 'Monday works. I will send the onboarding form today.');
  assert.match(m, /^\*\*Nick \(ProTech\)\*\* sent an SMS in Close\./);
  assert.match(m, /Deal: Contract sent · \$2,000\/month\./);
  assert.match(m, /nothing is sent/);
  assert.match(inboundMessage({ leadName: 'Acme', contactName: '', status: '', value: null, valuePeriod: '' }, a({ type: 'Call', text: '', disposition: 'no-answer' }), ''), /called \(missed: no answer\)/);
});

test('Slack switches: the engine posts HQ covers are off by default; SLACK_OFF=none or the own switch turns them on', () => {
  assert.deepEqual(slackOffGroups(undefined), ['alerts', 'reports', 'decisions']);
  assert.deepEqual(slackOffGroups('none'), []);
  assert.deepEqual(slackOffGroups('reports, bogus'), ['reports']);
  assert.equal(slackSwitch(undefined, undefined, 'decisions'), false);
  assert.equal(slackSwitch('on', undefined, 'decisions'), true, 'SLACK_DECISIONS=on wins');
  assert.equal(slackSwitch(undefined, 'none', 'alerts'), true);
  const c = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/x' } as NodeJS.ProcessEnv);
  assert.equal(c.slackReportsOn, false); assert.equal(c.slackDecisionsOn, false); assert.equal(c.slackAlertsOn, false);
  assert.equal(alertUrl(c), undefined, 'engine webhook alerts off');
  assert.equal(alertUrl({ ...c, slackAlertsOn: true }), 'https://hooks.slack.com/services/T/B/x');
});

// ---------- with Postgres ----------
test('agentMessage: inbox chat made once and reused, unread until opened, dedupe, owner-only agents never reach a member', { skip }, async () => {
  const a = await agentMessage(db, 'Riley', 'n8n: Reply intake failed.', { kind: 'update', push: 'error', link: '#/agents/Riley', dedupeKey: 'k1' }, T0);
  assert.equal(a.length, 1);
  const b = await agentMessage(db, 'riley', 'n8n: Bounce tracker failed.', { kind: 'needs_you', push: 'error' }, plus(1000));
  assert.equal(b[0].threadId, a[0].threadId, 'the same inbox chat');
  assert.equal((await agentMessage(db, 'Riley', 'again', { kind: 'update', dedupeKey: 'k1' }, plus(2000))).length, 0, 'the same key posts once');
  assert.equal((await agentMessage(db, 'Ledger', 'money', { kind: 'update', to: member.id })).length, 0, 'Ledger never reaches a member');
  assert.equal((await agentMessage(db, 'Nobody', 'x', { kind: 'update' })).length, 0);
  assert.equal((await agentMessage(db, 'Riley', '', { kind: 'update' })).length, 0);
  assert.deepEqual(await unreadCounts(db, owner), { total: 2, byAgent: { Riley: 2 } });
  assert.deepEqual(await unreadCounts(db, member), { total: 0, byAgent: {} });
  const n = await agentMessage(db, 'Cole', 'Nick emailed.', { kind: 'needs_you', thread: 'new', title: 'Nick: emailed', card: 'recDDDDDDDDDDDDDD', push: 'client' }, plus(3000));
  assert.notEqual(n[0].threadId, a[0].threadId, "Cole's own chat, not Riley's");
  const n2 = await agentMessage(db, 'Cole', 'Meeting recap ready.', { kind: 'update', thread: 'new', title: 'Recap' }, plus(3500));
  assert.equal(n2[0].threadId, n[0].threadId, 'one ongoing chat per agent: thread "new" no longer starts a chat per item (2026-12-01)');
  const link = (await db.query(`SELECT agent FROM hq_card_links WHERE decision_rec='recDDDDDDDDDDDDDD' AND thread_id=$1`, [n[0].threadId])).rows[0];
  assert.equal(link?.agent, 'Cole', 'the card is linked to the chat');
  // Over HTTP: the badge counts, the chat list, opening reads, the card in the message.
  const cookie = await login(OWNER);
  assert.deepEqual((await call('GET', '/hq/api/chat/unread', { cookie })).body, { total: 4, byAgent: { Riley: 2, Cole: 2 } });
  const list = (await call('GET', '/hq/api/chat/threads?agent=Riley', { cookie })).body.threads;
  assert.equal(list[0].unread, 2); assert.equal(list[0].inbox, true); assert.equal(list[0].title, 'Messages from Riley');
  assert.equal((await call('GET', '/hq/api/chat/latest?agent=Cole', { cookie })).body.threadId, n[0].threadId, 'the chat with an unread message opens first');
  const th = (await call('GET', `/hq/api/chat/threads/${n[0].threadId}`, { cookie })).body.thread;
  assert.equal(th.messages[0].proactive, true); assert.equal(th.messages[0].kind, 'needs_you'); assert.equal(th.messages[0].unread, true);
  assert.deepEqual(th.messages[0].tools.map((t: any) => [t.name, t.card]), [['show_card', 'recDDDDDDDDDDDDDD']]);
  const r1 = (await call('GET', `/hq/api/chat/threads/${a[0].threadId}`, { cookie })).body.thread;
  assert.equal(r1.messages[0].link, 'agents/Riley', 'the route is cleaned');
  assert.deepEqual((await call('GET', '/hq/api/chat/unread', { cookie })).body, { total: 0, byAgent: {} }, 'opened = read');
  // The member cannot read the owner's counts or chats.
  const mc = await login(MEMBER);
  assert.equal((await call('GET', `/hq/api/chat/threads/${a[0].threadId}`, { cookie: mc })).status, 404);
});

test('answering in the chat: the agent sees its own message first and carries on; the message is read', { skip }, async () => {
  const [m] = await agentMessage(db, 'Echo', 'Jane at Acme asked for the price. My draft is below.', { kind: 'question', thread: 'new' }, T0);
  const cookie = await login(OWNER);
  const r = await call('POST', '/hq/api/chat', { cookie, body: { agent: 'Echo', message: 'Tell her $2K a month.', threadId: m.threadId } });
  assert.equal(r.status, 200);
  assert.equal(r.body.threadId, m.threadId, 'the same chat');
  const msgs = seen[0];
  assert.equal(msgs[0].role, 'user', 'a note first (the model needs a user turn)');
  assert.match(String(msgs[0].content), /you messaged the owner first/);
  assert.equal(msgs[1].role, 'assistant');
  assert.match(String(msgs[1].content), /Jane at Acme asked for the price/);
  assert.equal((await unreadCounts(db, owner)).total, 0);
  assert.equal((await db.query(`SELECT push_state FROM hq_chat_messages WHERE id=$1`, [m.messageId])).rows[0].push_state, 'read', 'read before it was pushed: no push');
  assert.equal(await markThreadRead(db, owner.id, m.threadId), 0);
});

test('pushes: one per agent per 10 minutes ("Riley: 2 new"), none while in HQ, held in quiet hours, and the switches', { skip }, async () => {
  await devices();
  await agentMessage(db, 'Riley', 'n8n: Reply intake failed.', { kind: 'update', push: 'error' }, T0);
  let r = await flushAgentPushes(db, T0, { quiet: awake, present: () => false });
  assert.equal(r.pushed, 1);
  await flushPush(db, cfg(), sender, T0);
  assert.equal(sent.length, 1); assert.equal(sent[0].payload.title, 'Riley'); assert.match(sent[0].payload.url, /^#\/chat\/Riley\/\d+$/);
  // Two more within 10 minutes: held, then one push "Riley: 2 new".
  await agentMessage(db, 'Riley', 'n8n: Bounce tracker failed.', { kind: 'update', push: 'error' }, plus(60_000));
  await agentMessage(db, 'Riley', 'n8n: Sync failed.', { kind: 'update', push: 'error' }, plus(120_000));
  r = await flushAgentPushes(db, plus(5 * 60_000), { quiet: awake, present: () => false });
  assert.equal(r.pushed, 0); assert.equal(r.held, 2);
  r = await flushAgentPushes(db, plus(AGENT_MSG_LIMITS.batchMs + 1000), { quiet: awake, present: () => false });
  assert.equal(r.pushed, 1);
  await flushPush(db, cfg(), sender, plus(AGENT_MSG_LIMITS.batchMs + 1000));
  assert.equal(sent.length, 2); assert.equal(sent[1].payload.title, 'Riley: 2 new');
  // Another agent is its own window.
  await agentMessage(db, 'Cole', 'Nick emailed.', { kind: 'needs_you', push: 'client' }, plus(AGENT_MSG_LIMITS.batchMs + 2000));
  assert.equal((await flushAgentPushes(db, plus(AGENT_MSG_LIMITS.batchMs + 2000), { quiet: awake, present: () => false })).pushed, 1);
  // In HQ: no push (the badge shows it), and it is not pushed later.
  await agentMessage(db, 'Atlas', 'Campaign X is at 60%.', { kind: 'update' }, plus(3 * AGENT_MSG_LIMITS.batchMs));
  r = await flushAgentPushes(db, plus(3 * AGENT_MSG_LIMITS.batchMs), { quiet: awake, present: (uid) => uid === owner.id });
  assert.equal(r.present, 1); assert.equal(r.pushed, 0);
  assert.equal((await flushAgentPushes(db, plus(4 * AGENT_MSG_LIMITS.batchMs), { quiet: awake, present: () => false })).pushed, 0);
  // Quiet hours: held, then pushed when they end.
  await agentMessage(db, 'Scout', 'List ready.', { kind: 'update' }, plus(5 * AGENT_MSG_LIMITS.batchMs));
  r = await flushAgentPushes(db, plus(5 * AGENT_MSG_LIMITS.batchMs), { quiet: async () => true, present: () => false });
  assert.equal(r.quiet, true); assert.equal(r.held, 1); assert.equal(r.pushed, 0);
  assert.equal((await flushAgentPushes(db, plus(6 * AGENT_MSG_LIMITS.batchMs), { quiet: awake, present: () => false })).pushed, 1);
  // The owner's "client messages" switch off: Cole's next one is not pushed (it stays in chat, unread).
  const cookie = await login(OWNER);
  assert.equal((await call('PUT', '/hq/api/push/settings', { cookie, body: { client: false } })).status, 200);
  await agentMessage(db, 'Cole', 'Maria texted.', { kind: 'needs_you', push: 'client' }, plus(8 * AGENT_MSG_LIMITS.batchMs));
  assert.equal((await flushAgentPushes(db, plus(8 * AGENT_MSG_LIMITS.batchMs), { quiet: awake, present: () => false })).pushed, 0);
  assert.equal((await unreadCounts(db, owner)).byAgent.Cole, 2);
});

test('notification settings per person over HTTP: defaults by role, desktop replies switch, reply cards reach Josh only', { skip }, async () => {
  await devices();
  const oc = await login(OWNER), mc = await login(MEMBER);
  const o = (await call('GET', '/hq/api/push/settings', { cookie: oc })).body;
  assert.equal(o.settings.reply, false); assert.equal(o.settings.client, true); assert.equal(o.settings.error, true); assert.equal(o.settings.deploy, true); assert.equal(o.desktopReplies, false);
  const m = (await call('GET', '/hq/api/push/settings', { cookie: mc })).body;
  assert.deepEqual(Object.entries(m.settings).filter(([, v]) => v).map(([k]) => k), ['reply']); assert.equal(m.desktopReplies, true);
  assert.equal((await call('PUT', '/hq/api/push/settings', { cookie: mc, body: { desktopReplies: false } })).body.desktopReplies, false);
  assert.equal((await call('PUT', '/hq/api/push/settings', { cookie: mc, body: { desktopReplies: 'yes' } })).status, 400);
  assert.equal((await call('GET', '/hq/api/push/settings', { cookie: mc })).body.settings.reply, true, 'saving desktop kept the push switches');
  // A reply card: Josh gets it, Alex does not (his default); an approval card: Alex only.
  await notify(db, decisionEvent({ id: 'recRRRRRRRRRRRRRR', title: 'Reply to Jane', agent: 'Echo', client: 'Acme', pile: 'Replies', issue: '' }), T0);
  await notify(db, decisionEvent({ id: 'recFFFFFFFFFFFFFF', title: 'Fix n8n', agent: 'Riley', client: '', pile: 'Fixes' as any, issue: '' }), T0);
  assert.deepEqual((await logRows(member.id)).map((x) => x.type), ['reply']);
  assert.deepEqual((await logRows(owner.id)).map((x) => x.type), ['decision']);
});

test('Riley n8n alerts: one chat message per new group, repeats only counted, back after a quiet day, "and N more" past 10', { skip }, async () => {
  const f = (wf: string, error: string, id: string, atIso: string): Found => ({ source: 'n8n', where: `${wf} › Node`, title: 'x', error, details: { executionIds: [id] }, key: id, at: atIso });
  let r = await alertN8nErrors(db, [f('Reply intake', 'Timeout after 30000 ms', '1', '2026-11-30T16:50:00Z'), f('Reply intake', 'Timeout after 31000 ms', '2', '2026-11-30T16:55:00Z'), f('Bounce tracker', '403 Forbidden', '3', '2026-11-30T16:56:00Z')], T0);
  assert.deepEqual(r, { groups: 2, fresh: 2, messages: 2 });
  const msgs = (await db.query(`SELECT author, kind, push_kind, text FROM hq_chat_messages ORDER BY id`)).rows;
  assert.deepEqual(msgs.map((m) => [m.author, m.kind, m.push_kind]), [['Riley', 'update', 'error'], ['Riley', 'needs_you', 'error']]);
  assert.match(msgs[0].text, /n8n: \*\*Reply intake\*\* failed: Timeout after # ms|Timeout after 30000 ms/);
  r = await alertN8nErrors(db, [f('Reply intake', 'Timeout after 32000 ms', '4', '2026-11-30T17:10:00Z')], plus(15 * 60_000));
  assert.deepEqual(r, { groups: 1, fresh: 0, messages: 0 }, 'a repeat: counted, no message');
  assert.equal(Number((await db.query(`SELECT runs FROM hq_riley_n8n_groups WHERE workflow='Reply intake'`)).rows[0].runs), 3);
  r = await alertN8nErrors(db, [f('Reply intake', 'Timeout after 30000 ms', '5', '2026-12-02T17:00:00Z')], new Date(T0.getTime() + RILEY_WATCH.quietMs + 3 * 3_600_000));
  assert.equal(r.messages, 1, 'back after a quiet day');
  assert.match((await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text, /came back after a quiet day/);
  const many = Array.from({ length: 12 }, (_, i) => f(`Flow ${i}`, `Broken thing ${String.fromCharCode(97 + i)}`, `m${i}`, '2026-11-30T16:00:00Z'));
  r = await alertN8nErrors(db, many, plus(30 * 60_000));
  assert.equal(r.fresh, 12); assert.equal(r.messages, 11, '10 messages and one "and 2 more"');
  assert.match((await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text, /^And 2 more new n8n errors in this check: Flow 10, Flow 11/);
  // All in the one Riley chat.
  assert.equal(Number((await db.query(`SELECT count(DISTINCT thread_id)::int AS n FROM hq_chat_messages`)).rows[0].n), 1);
});

test('Riley watch status and health: last check, new today, late after 30 minutes (said once in chat)', { skip }, async () => {
  const on = cfg({ rileyOn: true, n8nApiKey: 'k' });
  assert.equal((await rileyWatchStatus(db, cfg({ rileyOn: false }), T0)).on, false);
  assert.match((await rileyWatchStatus(db, cfg({ rileyOn: true, n8nApiKey: '' }), T0)).reason, /N8N_API_KEY/);
  await db.query(`INSERT INTO jobs (kind, record_id, input, status, updated_at) VALUES ('riley.collect','riley-collect','{}','succeeded',$1)`, [new Date(T0.getTime() - 10 * 60_000)]);
  await alertN8nErrors(db, [{ source: 'n8n', where: 'Reply intake › N', title: 'x', error: 'Timeout', details: {}, key: '1', at: '2026-11-30T16:00:00Z' }], T0);
  let s = await rileyWatchStatus(db, on, T0, 0);
  assert.equal(s.on, true); assert.equal(s.stale, false); assert.equal(s.newToday, 1); assert.equal(s.lastCheck, new Date(T0.getTime() - 10 * 60_000).toISOString());
  assert.equal(await rileyHealthCheck(db, on, plus(10 * 60_000), 0), false, '20 minutes: fine');
  s = await rileyWatchStatus(db, on, plus(25 * 60_000), 0);
  assert.equal(s.stale, true); assert.equal(s.staleMinutes, 35);
  assert.equal(await rileyHealthCheck(db, on, plus(25 * 60_000), 0), true, 'said once');
  assert.equal(await rileyHealthCheck(db, on, plus(40 * 60_000), 0), false, 'not again for the same late stretch');
  const last = (await db.query(`SELECT kind, text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(last.kind, 'needs_you'); assert.match(last.text, /haven't checked n8n for errors in over 30 minutes/);
  // Off: never late.
  assert.equal((await rileyWatchStatus(db, cfg({ rileyOn: false }), plus(5 * 3_600_000), 0)).stale, false);
  // On the HQ Riley page.
  const cookie = await login(OWNER);
  const page = (await call('GET', '/hq/api/agents/Riley', { cookie })).body;
  assert.ok('rileyWatch' in page);
  assert.equal((await call('GET', '/hq/api/agents/Cole', { cookie })).body.rileyWatch, undefined);
});

test('Echo tells Alex about a reply that needs him, with the card; Cole for Dulcy\'s own prospects', { skip }, async () => {
  const base = { replyAt: '2026-11-30T16:00:00Z', who: 'Jane at Acme', client: 'Acme Co', campaign: 'Q4', latest: 'Do you work with dentists?', theySaid: 'Asks about dentists', action: 'ask_alex' as const, question: 'Do we take dentists?', draft: 'Hi Jane, yes we do.', ready: false, decisionId: 'recDDDDDDDDDDDDDD' };
  const a = await tellAlexAboutReply(db, { ...base, emailsRec: 'recEEEEEEEEEEEEEE', wsRec: 'recCLIENTxxxxxxxx' }, T0);
  const b = await tellAlexAboutReply(db, { ...base, emailsRec: 'recEEEEEEEEEEEEEF', wsRec: DULCY_WS, who: 'Nick at ProTech', ready: true }, T0);
  assert.equal(a.length, 1); assert.equal(b.length, 1);
  assert.equal((await tellAlexAboutReply(db, { ...base, emailsRec: 'recEEEEEEEEEEEEEE', wsRec: 'recCLIENTxxxxxxxx' }, T0)).length, 0, 'once per reply');
  const rows = (await db.query(`SELECT m.author, m.push_kind, m.link, t.title FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id ORDER BY m.id`)).rows;
  assert.deepEqual(rows.map((r) => [r.author, r.push_kind, r.link]), [['Echo', 'client', 'thread/recEEEEEEEEEEEEEE'], ['Cole', 'client', 'thread/recEEEEEEEEEEEEEF']]);
  assert.equal(rows[0].title, 'Messages from Echo', "Echo's one ongoing chat (2026-12-01: one conversation per agent)");
});

test('Close inbound watch: first look records, then each new incoming touch is one Cole message with a draft (bounded)', { skip }, async () => {
  const opp: CloseOpportunity = { id: 'oppo_1', leadId: 'lead_1', leadName: 'ProTech', status: 'Contract sent', statusType: 'active', value: 2000, valuePeriod: 'monthly', confidence: 70, created: '2026-11-20T00:00:00Z', updated: '2026-11-30T15:00:00Z', won: '', note: '', contactName: 'Nick', userName: '', statusId: '', pipelineId: '' };
  let acts: CloseActivity[] = [{ id: 'acti_old', type: 'Email', at: '2026-11-30T14:00:00Z', direction: 'incoming', subject: 'Contract', text: 'Old one', status: 'inbox', disposition: '', durationSec: null, userName: '' }];
  const close = { async opportunities() { return [opp, { ...opp, id: 'oppo_2', leadId: 'lead_2', statusType: 'won' }]; }, async activities(lead: string) { return lead === 'lead_1' ? acts : []; } } as unknown as CloseClient;
  const drafts: string[] = [];
  const draft = async (x: { said: string }) => { drafts.push(x.said); return 'Monday works.'; };
  const c = cfg({ closeApiKey: 'k' });
  let r = await closeInboundWatch(db, c, { close, draft }, T0);
  assert.deepEqual([r.deals, r.fresh, r.messages], [1, 0, 0], 'first look: records what is there');
  acts = [...acts, { id: 'acti_new', type: 'SMS', at: '2026-11-30T16:30:00Z', direction: 'incoming', subject: '', text: 'Can we start Monday?', status: '', disposition: '', durationSec: null, userName: '' },
    { id: 'acti_out', type: 'SMS', at: '2026-11-30T16:31:00Z', direction: 'outgoing', subject: '', text: 'Sure', status: '', disposition: '', durationSec: null, userName: '' }];
  r = await closeInboundWatch(db, c, { close, draft }, plus(10 * 60_000));
  assert.deepEqual([r.fresh, r.messages, r.drafts], [1, 1, 1]);
  assert.deepEqual(drafts, ['Can we start Monday?']);
  const m = (await db.query(`SELECT author, kind, push_kind, text FROM hq_chat_messages`)).rows[0];
  assert.equal(m.author, 'Cole'); assert.equal(m.push_kind, 'client');
  assert.match(m.text, /\*\*Nick \(ProTech\)\*\* sent an SMS in Close\.[\s\S]*Can we start Monday\?[\s\S]*> Monday works\./);
  r = await closeInboundWatch(db, c, { close, draft }, plus(20 * 60_000));
  assert.equal(r.messages, 0, 'never twice');
  // No drafter: the message says why there is no draft.
  acts = [...acts, { id: 'acti_call', type: 'Call', at: '2026-11-30T17:20:00Z', direction: 'incoming', subject: '', text: '', status: '', disposition: 'no-answer', durationSec: 0, userName: '' }];
  r = await closeInboundWatch(db, c, { close, draft: null }, plus(30 * 60_000));
  assert.equal(r.messages, 1);
  assert.match((await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text, /called \(missed: no answer\)[\s\S]*No draft: the chat model is off/);
  // One card per email (2026-12-04): with Gmail connected the Gmail draft card owns emails; Close still brings SMS.
  acts = [...acts, { id: 'acti_mail2', type: 'Email', at: '2026-11-30T17:40:00Z', direction: 'incoming', subject: 'Re: plan', text: 'Fair, but the list was weak.', status: 'inbox', disposition: '', durationSec: null, userName: '' },
    { id: 'acti_sms2', type: 'SMS', at: '2026-11-30T17:41:00Z', direction: 'incoming', subject: '', text: 'Call me?', status: '', disposition: '', durationSec: null, userName: '' }];
  r = await closeInboundWatch(db, c, { close, draft, gmailOn: true }, plus(40 * 60_000));
  assert.deepEqual([r.fresh, r.messages], [1, 1], 'the SMS only');
  assert.match((await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text, /sent an SMS[\s\S]*Call me\?/);
});

// 2026-12-09 (Alex): a text from a lead with no open deal never popped up in Cole. Any lead's incoming text now does.
test('Close inbound watch: a text from ANY lead (no open deal) pops up in Cole', { skip }, async () => {
  let extra: { leadId: string; leadName: string; a: CloseActivity }[] = [];
  const close = { async opportunities() { return []; }, async activities() { return []; }, async recentInbound() { return extra; } } as unknown as CloseClient;
  const c = cfg({ closeApiKey: 'k' });
  const t = new Date('2026-12-09T15:00:00Z');
  await closeInboundWatch(db, c, { close, draft: null, gmailOn: false }, t);
  extra = [{ leadId: 'lead_9', leadName: 'Alex Rivera', a: { id: 'acti_any', type: 'SMS', at: '2026-12-09T15:05:00Z', direction: 'incoming', subject: '', text: 'Got a minute today?', status: '', disposition: '', durationSec: null, userName: '' } }];
  const r = await closeInboundWatch(db, c, { close, draft: null, gmailOn: false }, new Date('2026-12-09T15:10:00Z'));
  assert.equal(r.messages, 1);
  assert.match((await db.query(`SELECT text FROM hq_chat_messages ORDER BY id DESC LIMIT 1`)).rows[0].text, /\*\*Alex Rivera\*\* sent an SMS in Close\.[\s\S]*Got a minute today\?/);
});
