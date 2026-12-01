// New posts to client Slack channels from chat (Alex 2026-12-01: "can we get out this video to the clients"). The agent
// only drafts ONE card; only the owner's tap posts, once per channel; a double tap is ignored; members get a 403; a
// failed channel is reported. Fake Slack and fake Airtable; made-up channels; no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { _setChatSlackFetch, sendDraft } from '../src/hq/chatSend.js';
import { draftSlackPost, DRIVE_NOTE } from '../src/hq/chatSlackPost.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.test', MEMBER = 'member@example.test', MEMBER_PW = 'member long password 1';
let db: Db; let server: http.Server; let port = 0; let webDir = '';
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', SLACK_BOT_TOKEN: 'xoxb-test' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined };
}

// ---------- fake Airtable (Workspace IDs) + fake Slack ----------
const WS_ROWS = [
  { id: 'recJx0WwHsdsvcVIN', fields: { Name: 'Dulcy', Status: 'Active', 'Slack Channel': 'C0DULCY0001' } },
  { id: 'recA', fields: { Name: 'Alpha Roofing', Status: 'Active', 'Slack Channel': 'https://x.slack.com/archives/C0ALPHA0001' } },
  { id: 'recB', fields: { Name: 'Beta Legal', Status: 'Active', 'Slack Channel': '#beta (C0BETA00001)' } },
  { id: 'recT', fields: { Name: 'Twenty West Media', Status: 'Active', 'Slack Channel': 'C0TWEST0001' } },
];
const at = { list: async (_t: string, formula: string) => (/\{Status\}='Active'/.test(formula) ? WS_ROWS : []) } as any;
let posts: { channel: string; text: string }[] = [];
let failChannel = '';
const fakeSlack = (async (u: string, init: any) => {
  const x = new URL(u);
  if (x.pathname.endsWith('/chat.postMessage')) {
    const b = JSON.parse(init.body);
    if (b.channel === failChannel) return new Response(JSON.stringify({ ok: false, error: 'not_in_channel' }), { status: 200 });
    posts.push({ channel: b.channel, text: b.text });
    return new Response(JSON.stringify({ ok: true, channel: b.channel, ts: `17000.${posts.length}` }), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: false, error: 'unknown_method' }), { status: 200 });
}) as unknown as typeof fetch;

interface Res { status: number; body: any; headers: http.IncomingHttpHeaders }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    if (method !== 'GET') headers.origin = `https://${host}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* html */ } resolve({ status: res.statusCode ?? 0, headers: res.headers, body }); });
    });
    req.on('error', reject); if (data !== undefined) req.write(data); req.end();
  });
}
const login = async (email: string, password: string) => {
  const r = await call('POST', '/hq/api/auth/login', { body: { email, password } });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
};

before(async () => {
  _setChatSlackFetch(fakeSlack);
  if (skip) return;
  db = createPool(url!); await migrate(db);
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>HQ</title>');
  server = createServer(db, cfg(), { at, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { _setChatSlackFetch(undefined); if (!skip) { server.close(); await db.end(); fs.rmSync(webDir, { recursive: true, force: true }); } });
let ownerId = 0, memberId = 0;
beforeEach(async () => {
  posts = []; failChannel = '';
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_agent_writes RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
  await upsertUser(db, MEMBER, 'member', MEMBER_PW, 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id);
  memberId = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [MEMBER])).rows[0].id);
});
const ctxOf = (o: Partial<{ agent: string; owner: boolean; asked: boolean }> = {}) => ({ agent: o.agent ?? 'Atlas', threadId: 1, userId: o.owner === false ? memberId : ownerId, owner: o.owner ?? true, asked: o.asked ?? false });
const VIDEO = 'Client update video: https://drive.google.com/file/d/abc123/view';

test('draft_slack_post: one card with every Active client channel (Dulcy left out), Drive reminder, nothing posted', { skip }, async () => {
  const owner = { id: ownerId, email: OWNER, name: 'Alex', role: 'owner' as const };
  const member = { id: memberId, email: MEMBER, name: 'Josh', role: 'member' as const };
  const seen: string[][] = [];
  let script: any[] = [{ content: [{ type: 'tool_use', id: 'p1', name: 'draft_slack_post', input: { text: VIDEO, clients: ['all'] } }], stop_reason: 'tool_use' }];
  const model: ChatModel = async (_s, _v, _m, tools) => { seen.push(tools.map((t) => t.name)); return script.shift() ?? { content: [{ type: 'text', text: 'Card is ready: tap Send.' }], stop_reason: 'end_turn' }; };
  const r = await chatTurn({ db, cfg: cfg(), at, model, user: owner }, { agent: 'Atlas', message: 'can we get out this video to the clients' });
  assert.ok(seen[0].includes('draft_slack_post'));
  assert.deepEqual(r.reply.tools.map((t) => [t.name, t.card]), [['draft_slack_post', 'send:1']]);
  const row = (await db.query(`SELECT status, channel, payload FROM hq_chat_sends`)).rows;
  assert.equal(row.length, 1, 'one card');
  assert.equal(row[0].status, 'draft'); assert.equal(row[0].channel, 'slack_post');
  assert.deepEqual(row[0].payload.targets, [{ client: 'Alpha Roofing', channel: 'C0ALPHA0001' }, { client: 'Beta Legal', channel: 'C0BETA00001' }, { client: 'Twenty West Media', channel: 'C0TWEST0001' }]);
  assert.equal(row[0].payload.note, DRIVE_NOTE);
  assert.equal(posts.length, 0, 'drafting posts nothing');
  for (const agent of ['Ada', 'Echo'] as const) { script = []; await chatTurn({ db, cfg: cfg(), at, model, user: owner }, { agent, message: 'hi' }); assert.ok(seen.at(-1)!.includes('draft_slack_post'), agent); }
  script = []; await chatTurn({ db, cfg: cfg(), at, model, user: member }, { agent: 'Atlas', message: 'hi' });
  assert.ok(!seen.at(-1)!.includes('draft_slack_post'), 'members never get it');
  await assert.rejects(draftSlackPost(db, at, ctxOf({ owner: false }), { text: VIDEO }), /Alex's own chat/);
  await assert.rejects(draftSlackPost(db, at, ctxOf({ asked: true }), { text: VIDEO }), /Alex's own chat/);
  await assert.rejects(draftSlackPost(db, at, ctxOf({ agent: 'Scribe' }), { text: VIDEO }), /Ada's, Atlas's and Echo's/);
  // Exclude when Alex says so; a named list; an unknown name is refused.
  const ex = await draftSlackPost(db, at, ctxOf(), { text: 'Hi all', exclude: ['twenty west'] });
  assert.deepEqual(ex.data.channels, ['Alpha Roofing', 'Beta Legal']); assert.equal((ex.data as any).reminder, undefined);
  assert.deepEqual((await draftSlackPost(db, at, ctxOf(), { text: 'Hi', clients: ['Beta'] })).data.channels, ['Beta Legal']);
  await assert.rejects(draftSlackPost(db, at, ctxOf(), { text: 'Hi', clients: ['Gamma'] }), /not an Active client/);
  assert.equal(posts.length, 0);
});

test('the tap: owner only (member 403), posts once per channel, double tap ignored, a failed channel is reported and logged', { skip }, async () => {
  await draftSlackPost(db, at, ctxOf(), { text: VIDEO });
  const ownerC = await login(OWNER, PW);
  const memberC = await login(MEMBER, MEMBER_PW);
  assert.equal((await call('GET', '/hq/api/chat/sends/1', { cookie: memberC })).status, 403);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: memberC, body: {} })).status, 403, 'a member cannot post');
  assert.equal(posts.length, 0);
  failChannel = 'C0BETA00001';
  const [a, b] = await Promise.all([call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: { body: `${VIDEO}\nEnjoy!` } }), call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: { body: `${VIDEO}\nEnjoy!` } })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], 'the double tap is ignored');
  const v = (a.status === 200 ? a : b).body;
  assert.equal(posts.length, 2, 'once per channel that works');
  assert.deepEqual(posts.map((x) => x.channel), ['C0ALPHA0001', 'C0TWEST0001']);
  assert.ok(posts.every((x) => x.text === `${VIDEO}\nEnjoy!`), 'the edited message');
  assert.equal(v.status, 'sent');
  assert.match(v.result, /posted 2 of 3; failed: Beta Legal \(not_in_channel\)/);
  assert.deepEqual(v.email.results.map((r: any) => [r.client, r.ok, r.error ?? null]), [['Alpha Roofing', true, null], ['Beta Legal', false, 'not_in_channel'], ['Twenty West Media', true, null]]);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: {} })).status, 409);
  assert.equal(posts.length, 2, 'never twice');
  const w = (await db.query(`SELECT agent, by_name, action, target, after FROM hq_agent_writes`)).rows;
  assert.equal(w.length, 1); assert.deepEqual([w[0].agent, w[0].by_name, w[0].action, w[0].target], ['Atlas', 'Alex', 'slack_post', 'send:1']);
  assert.equal(w[0].after.results.length, 3);
  // Every channel failing = Failed, still reported per channel.
  await draftSlackPost(db, at, ctxOf(), { text: 'Hi', clients: ['Beta Legal'] });
  const f = await sendDraft(db, cfg(), 2, 'Alex');
  assert.equal((f.view as any).status, 'failed'); assert.match((f.view as any).result, /posted 0 of 1; failed: Beta Legal \(not_in_channel\)/);
});
