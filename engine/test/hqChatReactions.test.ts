// Reactions and reply threads in HQ chat (Alex 2026-11-30: "react to chats with emojis and reply in threads ...
// yes, no, maybe so"). Reactions are saved per person, removed by a second tap, and passed to the agent next turn as
// feedback (never approval: a 👍 on a draft card does not send it). Thread replies hang under one top message, the
// agent answers inside the thread with that message as context, and the main chat only counts them.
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
import type { ChatModel } from '../src/hq/chat.js';
import { QUICK_REACTIONS, REACTION_RULE, cleanEmoji } from '../src/hq/chatReact.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
interface Seen { stable: string[]; varying: string; messages: any[] }
let seen: Seen[];
let n = 0;
const model: ChatModel = async (stable, varying, messages) => {
  seen.push({ stable, varying, messages: JSON.parse(JSON.stringify(messages)) });
  n++;
  return { content: [{ type: 'text', text: `Answer ${n}. Sources: HQ chat` }], stop_reason: 'end_turn' };
};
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
const ask = (cookie: string, body: Record<string, unknown>) => call('POST', '/hq/api/chat', { cookie, body: { agent: 'Atlas', ...body } });
const react = (cookie: string, id: number, emoji: string) => call('POST', `/hq/api/chat/messages/${id}/react`, { cookie, body: { emoji } });
/** All the text the model was given in one turn (history as plain text). */
const said = (s: Seen) => s.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b: any) => b.text ?? '').join('\n'))).join('\n---\n');

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqreact-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, chatModel: model, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  seen = []; n = 0;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_chat_threads, hq_chat_messages, hq_chat_reactions, hq_chat_sends RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
  await upsertUser(db, MEMBER, 'member', PW, 'Josh');
});

test('emoji check: one emoji (skin tone, flags, ‼️ included); words, numbers and long strings are refused', () => {
  for (const e of [...QUICK_REACTIONS, '🤔', '👍🏽', '🇺🇸', '👨‍💻']) assert.equal(cleanEmoji(e), e, e);
  for (const bad of ['yes', '1', '#', '', '<b>', '👍 yes', '👍👍👍👍👍👍👍👍👍']) assert.equal(cleanEmoji(bad), null, bad);
  assert.match(REACTION_RULE, /NEVER approval of a send/);
});

test('reactions: saved per person, shown with counts, a second tap removes them; only in your own chat', { skip }, async () => {
  const owner = await login(OWNER), member = await login(MEMBER);
  const a = await ask(owner, { message: 'Which campaigns are past 60%?' });
  assert.equal(a.status, 200);
  const answer = a.body.reply.id as number;
  const on = await react(owner, answer, '👍');
  assert.equal(on.status, 200);
  assert.equal(on.body.on, true);
  assert.deepEqual(on.body.reactions, [{ emoji: '👍', count: 1, mine: true, by: ['Alex'] }]);
  assert.equal((await react(owner, answer, '‼️')).body.reactions.length, 2);
  const t = await call('GET', `/hq/api/chat/threads/${a.body.threadId}`, { cookie: owner });
  assert.deepEqual(t.body.thread.messages.find((m: any) => m.id === answer).reactions.map((r: any) => `${r.emoji}${r.count}`), ['👍1', '‼️1']);
  // Tap again: removed.
  const off = await react(owner, answer, '👍');
  assert.equal(off.body.on, false);
  assert.deepEqual(off.body.reactions.map((r: any) => r.emoji), ['‼️']);
  // Not an emoji; someone else's chat; a message that is not there.
  assert.equal((await react(owner, answer, 'yes')).status, 400);
  assert.equal((await react(member, answer, '👎')).status, 404, "Josh cannot react in Alex's chat");
  assert.equal((await react(owner, 999_999, '👍')).status, 404);
  // Josh in his own chat: his reaction is his, under his name.
  const j = await ask(member, { message: 'How did replies come in?' });
  const jr = await react(member, j.body.reply.id, '✅');
  assert.deepEqual(jr.body.reactions, [{ emoji: '✅', count: 1, mine: true, by: ['Josh'] }]);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_reactions`)).rows[0].n), 2);
});

test('reactions reach the agent next turn as feedback (👍 = yes, 👎 = no), never as approval', { skip }, async () => {
  const owner = await login(OWNER);
  const a = await ask(owner, { message: 'Should we top up GMG or start a new vertical?' });
  const threadId = a.body.threadId as number;
  assert.match(seen[0].stable[0], /Reactions and threads:/);
  assert.match(seen[0].stable[0], /NEVER approval of a send, launch, pause, spend/);
  assert.doesNotMatch(seen[0].varying, /Reactions in this chat/, 'no reactions yet');
  await react(owner, a.body.reply.id, '👍');
  await react(owner, a.body.question.id, '‼️');
  // A draft email card on the answer: the 👍 must not send it.
  const send = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload) VALUES ($1,'Atlas','gmail','{}') RETURNING id`, [threadId])).rows[0].id);
  const b = await ask(owner, { message: 'OK, what next?', threadId });
  assert.equal(b.status, 200);
  const v = seen[1].varying;
  assert.match(v, /Reactions in this chat \(feedback only, never approval of a send or spend\):/);
  assert.match(v, /Alex reacted 👍 \(yes \/ go ahead\) to your message: "Answer 1\. Sources: HQ chat" \[new since your last answer\]/);
  assert.match(v, /Alex reacted ‼️ \(important\) to the message from Alex: "Should we top up GMG/);
  assert.equal((await db.query(`SELECT status FROM hq_chat_sends WHERE id=$1`, [send])).rows[0].status, 'draft', 'a reaction never sends');
  // 👎 on the second answer; the 👍 is no longer new.
  await react(owner, b.body.reply.id, '👎');
  await ask(owner, { message: 'And then?', threadId });
  assert.match(seen[2].varying, /reacted 👎 \(no\) to your message: "Answer 2\./);
  assert.match(seen[2].varying, /reacted 👍 \(yes \/ go ahead\) to your message: "Answer 1\. Sources: HQ chat"\n/, 'old reaction, not marked new');
  // Removed reactions are gone from the next turn.
  await react(owner, a.body.reply.id, '👍'); await react(owner, b.body.reply.id, '👎'); await react(owner, a.body.question.id, '‼️');
  await ask(owner, { message: 'Last one', threadId });
  assert.doesNotMatch(seen[3].varying, /Reactions in this chat/);
});

test('reply in a thread: linked to its message, answered with that message as context, counted in the main chat', { skip }, async () => {
  const owner = await login(OWNER);
  const q1 = await ask(owner, { message: 'Which campaigns are past 60%?' });
  const threadId = q1.body.threadId as number;
  const parent = q1.body.reply.id as number; // "Answer 1."
  await ask(owner, { message: 'Any bounce rates over 2.5%?', threadId }); // Answer 2, main chat
  const r1 = await ask(owner, { message: 'Is the first one GMG?', threadId, replyTo: parent });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.replyTo, parent);
  assert.equal(r1.body.question.replyTo, parent);
  assert.equal(r1.body.reply.replyTo, parent);
  const ctx = said(seen[2]);
  assert.match(ctx, /reply thread on one message/);
  assert.match(ctx, /"""\nAnswer 1\. Sources: HQ chat\n"""/, 'the message it hangs under');
  assert.match(ctx, /Earlier in the chat \(for context\):\nAlex: Which campaigns are past 60%\?/);
  assert.doesNotMatch(ctx, /bounce rates|Answer 2/, 'later main-chat messages are not in the thread');
  assert.match(ctx, /Is the first one GMG\?$/);
  assert.equal(seen[2].messages[0].role, 'user');
  assert.match(seen[2].varying, /reply in a thread on one message from Atlas/);
  // A reply to a reply goes under the same top message; the thread's own history comes along.
  const r2 = await ask(owner, { message: 'And the second?', threadId, replyTo: r1.body.reply.id });
  assert.equal(r2.body.replyTo, parent);
  assert.match(said(seen[3]), /Is the first one GMG\?[\s\S]*Answer 3\.[\s\S]*And the second\?/);
  // The main chat: replies left out, the parent says "2 replies"... (4 messages: q, a in two turns).
  const t = await call('GET', `/hq/api/chat/threads/${threadId}`, { cookie: owner });
  assert.equal(t.body.thread.messages.length, 4);
  const top = t.body.thread.messages.find((m: any) => m.id === parent);
  assert.equal(top.replies, 4);
  assert.ok(top.lastReply);
  // The side thread.
  const s = await call('GET', `/hq/api/chat/messages/${parent}/replies`, { cookie: owner });
  assert.equal(s.status, 200);
  assert.equal(s.body.parent.id, parent);
  assert.deepEqual(s.body.replies.map((m: any) => m.text), ['Is the first one GMG?', 'Answer 3. Sources: HQ chat', 'And the second?', 'Answer 4. Sources: HQ chat']);
  assert.equal(s.body.readOnly, false);
  // A reply's own id opens the same thread.
  assert.equal((await call('GET', `/hq/api/chat/messages/${r1.body.reply.id}/replies`, { cookie: owner })).body.parent.id, parent);
  // The next main-chat turn does not see the thread.
  await ask(owner, { message: 'Back in the main chat', threadId });
  assert.doesNotMatch(said(seen[4]), /GMG\?|And the second/);
  // Reactions inside the thread reach the thread's next turn.
  await react(owner, r2.body.reply.id, '👎');
  await ask(owner, { message: 'Why?', threadId, replyTo: parent });
  assert.match(seen[5].varying, /reacted 👎 \(no\) to your message: "Answer 4\./);
});

test('reply in a thread: needs its chat, the message must be in that chat, and only your own chat', { skip }, async () => {
  const owner = await login(OWNER), member = await login(MEMBER);
  const a = await ask(owner, { message: 'First' });
  const b = await ask(owner, { message: 'Another chat' });
  assert.equal((await ask(owner, { message: 'x', replyTo: a.body.reply.id })).status, 400, 'no chat');
  assert.equal((await ask(owner, { message: 'x', threadId: b.body.threadId, replyTo: a.body.reply.id })).status, 404, 'message from another chat');
  assert.equal((await call('GET', `/hq/api/chat/messages/${a.body.reply.id}/replies`, { cookie: member })).status, 404, "Josh cannot open Alex's thread");
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE reply_to IS NOT NULL`)).rows[0].n), 0);
});
