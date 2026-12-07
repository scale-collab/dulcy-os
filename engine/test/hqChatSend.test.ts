// Email drafts from chat and the owner's Gmail (2026-11-30: "Cole should be able to send emails for me, Cole should be
// able to read my email"). An agent only drafts; only the owner's tap on the card's Send route sends, once. Gmail's token
// is sealed; reads are the owner's own chats only. Fake Close / Google / Gmail and made-up addresses; no live calls.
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
import { upsertUser, signValue, OAUTH_COOKIE } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { draftEmail, draftText, e164, sendDraft } from '../src/hq/chatSend.js';
import { _setChatCloseFetch } from '../src/hq/chatClose.js';
import { ALEX_SIGNATURE, _clearSendAsCache, _setGmailFetch, gmailClient, gmailConnectFinish, gmailConnectStart, gmailSearch, gmailThread, messageText, rawEmail, threadForChat, type GmailMsg } from '../src/hq/gmail.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.test', MEMBER = 'member@example.test', MEMBER_PW = 'member long password 1';
const PROSPECT = 'prospect@prospect.test';
let db: Db; let server: http.Server; let port = 0; let webDir = '';
function cfg(): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', HQ_GOOGLE_CLIENT_ID: 'gid', HQ_GOOGLE_CLIENT_SECRET: 'gsecret', CLOSE_API_KEY: 'close-key', CLOSE_SEND_FROM: `Owner <${OWNER}>` } as NodeJS.ProcessEnv),
    knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined,
  };
}

// ---------- fake Close + Google ----------
let calls: string[] = [];
let posted: any[] = [];
let failSend = false;
const fakeHttp = (async (u: string, init: any) => {
  const x = new URL(u); const method = init?.method ?? 'GET';
  calls.push(`${method} ${x.host}${x.pathname}`);
  const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  if (x.host === 'api.close.com') {
    if (x.pathname.endsWith('/lead/') && method === 'GET') return ok({ data: [{ id: 'lead_p1', display_name: 'Example Co', contacts: [{ emails: [{ email: PROSPECT }] }] }] });
    if (x.pathname.endsWith('/lead/lead_p1/') && method === 'GET') return ok({ id: 'lead_p1', display_name: 'Example Co', contacts: [{ name: 'Pat', emails: [{ email: PROSPECT }], phones: [{ phone: '+16185550143', phone_formatted: '+1 618-555-0143' }] }] });
    if (x.pathname.endsWith('/phone_number/') && method === 'GET') return ok({ data: [{ number: '+15555550100', supports_sms: true }, { number: '+15555550199', supports_sms: false }] });
    if (x.pathname.endsWith('/activity/sms/') && method === 'POST') { if (failSend) return new Response('{}', { status: 400 }); posted.push(JSON.parse(init.body)); return ok({ id: 'acti_sms1' }); }
    if (x.pathname.endsWith('/activity/email/') && method === 'POST') { if (failSend) return new Response('{}', { status: 400 }); posted.push(JSON.parse(init.body)); return ok({ id: 'acti_sent1' }); }
  }
  if (x.host === 'oauth2.googleapis.com' && x.pathname === '/token') {
    const b = new URLSearchParams(String(init.body));
    if (b.get('grant_type') === 'authorization_code') {
      const idt = `x.${Buffer.from(JSON.stringify({ email: OWNER })).toString('base64url')}.y`;
      return ok({ access_token: 'ya29.access', refresh_token: '1//refresh-secret-token-abcdefghijk', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/chat.messages https://www.googleapis.com/auth/chat.spaces.readonly', id_token: idt, expires_in: 3600 });
    }
    return ok({ access_token: 'ya29.access2', expires_in: 3600 });
  }
  if (x.host === 'oauth2.googleapis.com' && x.pathname === '/revoke') return ok({});
  if (x.host === 'gmail.googleapis.com') {
    if (x.pathname.endsWith('/messages') && method === 'GET') return ok({ messages: [{ id: 'm1', threadId: 't1' }] });
    if (x.pathname.endsWith('/messages/m1')) return ok({ id: 'm1', threadId: 't1', snippet: 'Can we start Monday?', labelIds: ['UNREAD'], payload: { headers: [{ name: 'From', value: `P <${PROSPECT}>` }, { name: 'Subject', value: 'Proposal' }, { name: 'Date', value: 'Sun, 29 Nov 2026' }] } });
    if (x.pathname.endsWith('/threads/t1')) return ok({ messages: [{ id: 'm1', payload: { headers: [{ name: 'From', value: `P <${PROSPECT}>` }, { name: 'Message-ID', value: '<abc@mail>' }], mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: Buffer.from('Can we start Monday?').toString('base64url') } }] } }] });
    if (x.pathname.endsWith('/settings/sendAs')) return ok({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true, isDefault: true }, { sendAsEmail: 'alias@example.test', displayName: 'Alex', verificationStatus: 'accepted' }, { sendAsEmail: 'pending@example.test', verificationStatus: 'pending' }] });
    if (x.pathname.endsWith('/messages/send') && method === 'POST') { posted.push(JSON.parse(init.body)); return ok({ id: 'gm-sent' }); }
  }
  return new Response('{}', { status: 404 });
}) as unknown as typeof fetch;

// ---------- HTTP helper (as hq.test.ts) ----------
interface Res { status: number; headers: http.IncomingHttpHeaders; body: any }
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
  _setChatCloseFetch(fakeHttp); _setGmailFetch(fakeHttp);
  if (skip) return;
  db = createPool(url!); await migrate(db);
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>HQ</title>');
  server = createServer(db, cfg(), { at: { list: async () => [] } as any, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { _setChatCloseFetch(undefined); _setGmailFetch(undefined); if (!skip) { server.close(); await db.end(); fs.rmSync(webDir, { recursive: true, force: true }); } });
let ownerId = 0, memberId = 0;
beforeEach(async () => {
  calls = []; posted = []; failSend = false;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_chat_threads, hq_chat_messages, hq_chat_sends, hq_gmail, alex_email_sends RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
  await upsertUser(db, MEMBER, 'member', MEMBER_PW, 'Josh');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id);
  memberId = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [MEMBER])).rows[0].id);
});
const ctxOf = (o: Partial<{ agent: string; owner: boolean; asked: boolean }> = {}) => ({ agent: o.agent ?? 'Cole', threadId: 1, userId: o.owner === false ? memberId : ownerId, owner: o.owner ?? true, asked: o.asked ?? false });

test('gmail (pure): the sent message is plain RFC 2822, headers cannot be injected; text from MIME parts', () => {
  const raw = Buffer.from(rawEmail({ from: OWNER, to: `${PROSPECT}\r\nBcc: other@x.test`, subject: 'Héllo', body: 'Line 1\nLine 2', inReplyTo: '<abc@mail>' }), 'base64url').toString('utf8');
  assert.ok(raw.startsWith(`From: ${OWNER}\r\nTo: ${PROSPECT} Bcc: other@x.test\r\n`), raw);
  assert.ok(!/\r\nBcc:/.test(raw), 'no injected header');
  assert.match(raw, /Subject: =\?UTF-8\?B\?/); assert.match(raw, /In-Reply-To: <abc@mail>/);
  assert.equal(messageText({ mimeType: 'text/html', body: { data: Buffer.from('<p>Hi&nbsp;there</p>').toString('base64url') } }), 'Hi there');
});

test('gmail client: GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET win, else HQ sign-in\'s client; none = not set up; redirect is /hq/api/auth/gmail/callback', () => {
  const base = { ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' };
  const both = loadConfig({ ...base, HQ_GOOGLE_CLIENT_ID: 'gid', HQ_GOOGLE_CLIENT_SECRET: 'gsec', GMAIL_CLIENT_ID: 'mid', GMAIL_CLIENT_SECRET: 'msec' } as NodeJS.ProcessEnv);
  assert.deepEqual(gmailClient(both), { id: 'mid', secret: 'msec' });
  assert.equal(new URL(gmailConnectStart(both, 1).location).searchParams.get('client_id'), 'mid');
  assert.equal(new URL(gmailConnectStart(both, 1).location).searchParams.get('redirect_uri'), 'https://hq.test.local/hq/api/auth/gmail/callback');
  const signIn = loadConfig({ ...base, HQ_GOOGLE_CLIENT_ID: 'gid', HQ_GOOGLE_CLIENT_SECRET: 'gsec', GMAIL_CLIENT_ID: 'mid' } as NodeJS.ProcessEnv);
  assert.deepEqual(gmailClient(signIn), { id: 'gid', secret: 'gsec' }, 'half a Gmail client falls back to sign-in\'s');
  const none = loadConfig(base as NodeJS.ProcessEnv);
  assert.equal(gmailClient(none), null);
  assert.throws(() => gmailConnectStart(none, 1), /not set up/);
});

test('draft_email: Cole drafts in the owner\'s chat; the card shows it; nothing is sent until the tap; members / asked / other agents cannot', { skip }, async () => {
  const owner = { id: ownerId, email: OWNER, name: 'Alex', role: 'owner' as const };
  const member = { id: memberId, email: MEMBER, name: 'Josh', role: 'member' as const };
  const seen: string[][] = [];
  let script: any[] = [{ content: [{ type: 'tool_use', id: 'd1', name: 'draft_email', input: { via: 'close', to: PROSPECT, subject: 'Monday start', body: 'Hi,\nMonday works.\nAlex' } }], stop_reason: 'tool_use' }];
  const model: ChatModel = async (stable, _v, _m, tools) => { seen.push(tools.map((t) => t.name)); if (seen.length === 1) assert.match(stable[0], /you never send/); return script.shift() ?? { content: [{ type: 'text', text: 'Draft is in the chat: tap Send.' }], stop_reason: 'end_turn' }; };
  const c = cfg();
  const at = { list: async () => [] } as any;
  const r = await chatTurn({ db, cfg: c, at, model, user: owner }, { agent: 'Cole', message: 'Email them that Monday works' });
  assert.ok(seen[0].includes('draft_email') && seen[0].includes('gmail_search') && seen[0].includes('close_lookup'));
  assert.deepEqual(r.reply.tools.map((t) => [t.name, t.card, t.note]), [['draft_email', 'send:1', 'draft #1 ready: Alex taps Send']]);
  const row = (await db.query(`SELECT status, channel, payload FROM hq_chat_sends WHERE id=1`)).rows[0];
  assert.equal(row.status, 'draft'); assert.equal(row.channel, 'close');
  assert.deepEqual([row.payload.leadId, row.payload.from, row.payload.to], ['lead_p1', `Owner <${OWNER}>`, PROSPECT]);
  assert.ok(!calls.some((x) => x.startsWith('POST')), 'drafting never sends');

  script = [];
  await chatTurn({ db, cfg: c, at, model, user: member }, { agent: 'Cole', message: 'hi' });
  assert.ok(!seen.at(-1)!.some((t) => t === 'draft_email' || t.startsWith('gmail_')), 'members never get drafts or Gmail');
  await chatTurn({ db, cfg: c, at, model, user: owner }, { agent: 'Riley', message: 'hi' });
  assert.ok(!seen.at(-1)!.includes('draft_email'), 'Riley does not draft emails');
  assert.ok(seen.at(-1)!.includes('gmail_search') && seen.at(-1)!.includes('gmail_thread'), 'every agent reads Alex\'s Gmail in his own chat');
  await chatTurn({ db, cfg: c, at, model, user: owner }, { agent: 'Atlas', message: 'hi' });
  assert.ok(seen.at(-1)!.includes('draft_email'), 'Atlas drafts client emails');
  const input = { via: 'close', to: PROSPECT, subject: 's', body: 'bb' };
  await assert.rejects(draftEmail(db, c, ctxOf({ owner: false }), input), /Alex's own chat/);
  await assert.rejects(draftEmail(db, c, ctxOf({ asked: true }), input), /Alex's own chat/);
  await assert.rejects(draftEmail(db, c, ctxOf({ agent: 'Scribe' }), input), /Ada's, Cole's, Echo's and Atlas's/);
  await assert.rejects(draftEmail(db, c, ctxOf(), { ...input, via: 'gmail' }), /Gmail is not connected/);
  await assert.rejects(draftEmail(db, c, ctxOf(), { ...input, cc: 'x@example.test' }), /cc works for Gmail drafts only/);
  await assert.rejects(draftEmail(db, c, ctxOf(), { ...input, to: 'a@x.test\r\nBcc: b@x.test' }), /one email address/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_sends`)).rows[0].n, 1, 'refused drafts save nothing');
});

test('the tap: owner only, sends once with the edits, a double tap is refused; Cancel; a failed send says why and is not retried', { skip }, async () => {
  const c = cfg();
  const mk = async () => (await draftEmail(db, c, ctxOf(), { via: 'close', to: PROSPECT, subject: 'Monday', body: 'Hi there' })).card;
  assert.equal(await mk(), 'send:1');
  const ownerC = await login(OWNER, PW);
  const memberC = await login(MEMBER, MEMBER_PW);
  assert.equal((await call('GET', '/hq/api/chat/sends/1', { cookie: memberC })).status, 403);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: memberC, body: {} })).status, 403, 'a member cannot send');
  assert.equal(posted.length, 0);
  const v = await call('GET', '/hq/api/chat/sends/1', { cookie: ownerC });
  assert.equal(v.body.status, 'draft'); assert.equal(v.body.email.to, PROSPECT);
  const s = await call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: { body: 'Hi there, Monday works.' } });
  assert.equal(s.status, 200, JSON.stringify(s.body)); assert.equal(s.body.status, 'sent'); assert.equal(s.body.decidedBy, 'Alex');
  assert.deepEqual(posted, [{ lead_id: 'lead_p1', direction: 'outgoing', status: 'outbox', sender: `Owner <${OWNER}>`, to: [PROSPECT], subject: 'Monday', body_text: 'Hi there, Monday works.' }]);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: {} })).status, 409, 'sent once');
  assert.equal(posted.length, 1);

  await mk();
  assert.equal((await call('POST', '/hq/api/chat/sends/2/cancel', { cookie: ownerC, body: {} })).body.status, 'cancelled');
  assert.equal((await call('POST', '/hq/api/chat/sends/2/send', { cookie: ownerC, body: {} })).status, 409);
  await mk(); failSend = true;
  const f = await sendDraft(db, c, 3, 'Alex');
  assert.equal((f.view as any).status, 'failed'); assert.match((f.view as any).result, /HTTP 400/);
  assert.equal((await sendDraft(db, c, 3, 'Alex')).status, 409, 'a failed send is not retried by itself');
});

test('Gmail: connect (owner only, token sealed, never returned), read, send only by the tap', { skip }, async () => {
  const c = cfg();
  const ownerC = await login(OWNER, PW);
  const memberC = await login(MEMBER, MEMBER_PW);
  assert.equal((await call('GET', '/hq/api/gmail/connect', { cookie: memberC })).status, 403);
  const st = await call('GET', '/hq/api/gmail/connect', { cookie: ownerC });
  assert.equal(st.status, 302);
  const loc = new URL(String(st.headers.location));
  assert.match(loc.searchParams.get('scope')!, /gmail\.readonly.*gmail\.send/);
  assert.equal(loc.searchParams.get('access_type'), 'offline');
  const state = loc.searchParams.get('state')!;
  const oauth = ([] as string[]).concat(st.headers['set-cookie'] ?? []).map((x) => x.split(';')[0]).find((x) => x.startsWith(`${OAUTH_COOKIE}=`))!;
  // A state made for a member is refused.
  const forged = `${OAUTH_COOKIE}=${signValue(c.hqSessionSecret!, `${state}:${Date.now()}:gmail:${memberId}`)}`;
  assert.equal((await gmailConnectFinish(db, c, new URLSearchParams({ state, code: 'c' }), forged)).ok, false);
  assert.equal((await call('GET', `/hq/api/auth/gmail/callback?state=${state}&code=good`)).headers.location?.includes('error='), true, 'no state cookie: refused');
  assert.equal((await call('GET', `/hq/api/auth/gmail/callback?state=wrong&code=good`, { cookie: oauth })).headers.location?.includes('error='), true, 'wrong state: refused');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_gmail`)).rows[0].n, 0, 'nothing stored before a good callback');
  const cb = await call('GET', `/hq/api/auth/gmail/callback?state=${state}&code=good`, { cookie: oauth });
  assert.equal(cb.status, 302); assert.match(String(cb.headers.location), /notifications\?gmail=1&notice=Gmail%20connected/);
  const row = (await db.query(`SELECT email, sealed_token FROM hq_gmail`)).rows[0];
  assert.equal(row.email, OWNER); assert.ok(row.sealed_token.startsWith('v1:') && !row.sealed_token.includes('refresh-secret'));
  const status = await call('GET', '/hq/api/gmail/status', { cookie: ownerC });
  assert.equal(status.body.connected, true); assert.ok(!JSON.stringify(status.body).includes('refresh'), 'the token is never returned');
  assert.equal((await call('GET', '/hq/api/gmail/status', { cookie: memberC })).status, 403);

  const s = await gmailSearch(db, c, { query: 'from:prospect' });
  assert.deepEqual((s.data as any).emails.map((e: any) => [e.subject, e.thread_id, e.unread]), [['Proposal', 't1', true]]);
  const t = await gmailThread(db, c, { thread_id: 't1' });
  assert.equal((t.data as any).messages[0].text, 'Can we start Monday?');
  posted = [];
  const d = await draftEmail(db, c, ctxOf(), { via: 'gmail', to: PROSPECT, subject: 'Re: Proposal', body: 'Yes, Monday.', thread_id: 't1', in_reply_to: '<abc@mail>' });
  assert.equal(posted.length, 0, 'the draft sends nothing');
  const sent = await call('POST', `/hq/api/chat/sends/${d.card.split(':')[1]}/send`, { cookie: ownerC, body: {} });
  assert.equal(sent.body.status, 'sent');
  assert.equal(posted[0].threadId, 't1');
  const rawSent = Buffer.from(posted[0].raw, 'base64url').toString('utf8');
  assert.ok(rawSent.startsWith(`From: ${OWNER}\r\nTo: ${PROSPECT}\r\nSubject: Re: Proposal\r\nIn-Reply-To: <abc@mail>`));
  // The one Gmail send (sendAlexEmail.ts, 2026-12-07): Alex's signature once, recorded under this draft's key.
  assert.equal(Buffer.from(rawSent.split('\r\n\r\n')[1], 'base64').toString('utf8').replace(/\r\n/g, '\n'), `Yes, Monday.\n\n${ALEX_SIGNATURE}`);
  assert.equal((await db.query(`SELECT status FROM alex_email_sends WHERE dedupe_key=$1`, [`chat-send:${d.card.split(':')[1]}`])).rows[0]?.status, 'sent');
  // Choose the sender (Alex 2026-12-03): Gmail's verified "Send mail as" addresses only; the card's pick is used.
  _clearSendAsCache();
  const d2 = await draftEmail(db, c, ctxOf(), { via: 'gmail', to: PROSPECT, subject: 'Hi', body: 'Hello there.' });
  assert.deepEqual((d2.data as any).from, OWNER);
  const v2 = await call('GET', `/hq/api/chat/sends/${d2.card.split(':')[1]}`, { cookie: ownerC });
  assert.deepEqual(v2.body.email.fromOptions, [OWNER, 'alias@example.test'], 'pending aliases are not offered');
  await assert.rejects(draftEmail(db, c, ctxOf(), { via: 'gmail', to: PROSPECT, subject: 'Hi', body: 'Hello.', from: 'pending@example.test' }), /not a "Send mail as" address/);
  assert.equal((await call('POST', `/hq/api/chat/sends/${d2.card.split(':')[1]}/send`, { cookie: ownerC, body: { from: 'evil@example.test' } })).status, 400);
  posted = [];
  const s2 = await call('POST', `/hq/api/chat/sends/${d2.card.split(':')[1]}/send`, { cookie: ownerC, body: { from: 'alias@example.test' } });
  assert.equal(s2.body.status, 'sent'); assert.equal(s2.body.email.from, 'alias@example.test');
  assert.ok(Buffer.from(posted[0].raw, 'base64url').toString('utf8').startsWith(`From: Alex <alias@example.test>\r\nTo: ${PROSPECT}`));
  // Every email card can switch (2026-12-04): a card saved before the picker existed (no fromOptions) still gets it.
  const dOld = await draftEmail(db, c, ctxOf(), { via: 'gmail', to: PROSPECT, subject: 'Old', body: 'Old card.' });
  const id3 = dOld.card.split(':')[1];
  await db.query(`UPDATE hq_chat_sends SET payload = payload - 'fromOptions' WHERE id=$1`, [id3]);
  assert.deepEqual((await call('GET', `/hq/api/chat/sends/${id3}`, { cookie: ownerC })).body.email.fromOptions, [OWNER, 'alias@example.test']);
  const d3 = await draftEmail(db, c, ctxOf(), { via: 'gmail', to: PROSPECT, subject: 'Hi', body: 'Hello.', from: 'ALIAS@example.test' });
  assert.equal((d3.data as any).from, 'alias@example.test', 'the agent can pick the alias too');
  assert.equal((await call('POST', '/hq/api/gmail/disconnect', { cookie: ownerC, body: {} })).body.connected, false);
  assert.ok(calls.includes('POST oauth2.googleapis.com/revoke'));
});

test('gmail thread for the chat (Alex 2026-12-04 "why do agents say emails get cut off"): the newest message is whole, quoted history left out, older ones say how to read them whole', () => {
  const msg = (id: string, text: string) => ({ id, threadId: 't', internalMs: 0, labels: [], from: 'x', fromEmail: 'x', fromName: '', to: 'y', cc: '', subject: 's', date: 'd', messageId: '', headers: {}, text, calendar: '' }) as GmailMsg;
  const long = 'Old proposal text. '.repeat(400);
  const billy = `it sounds very impersonal, really stock / cold. If I were on the receiving end of those, I would immediately delete them.\nPlease exclude: Acme, Foo Inc, Jane Doe.\n\nOn Mon, Nov 10, 2026 at 9:00 AM Alex <a@x.com> wrote:\n> ${long}`;
  const out = threadForChat([msg('m1', long), msg('m2', long), msg('m3', long), msg('m4', billy)]);
  assert.match(out[3].text, /Please exclude: Acme, Foo Inc, Jane Doe\.$/, 'the newest message is whole');
  assert.ok(!out[3].text.includes('Old proposal'), 'its quoted history is left out');
  assert.equal(out[3].shortened, undefined);
  assert.ok(out.some((m) => m.shortened && m.shortened.includes('message_id')), 'an older message that does not fit says how to read it whole');
  assert.ok(JSON.stringify(out).length < 12_000);
});


test('texts from Close (Alex 2026-12-07): drafted like an email, sent only by the tap, once, to a number on the lead', { skip }, async () => {
  const c = cfg();
  assert.equal(e164('+1 618-555-0143'), '+16185550143'); assert.equal(e164('(618) 555-0143'), '+16185550143'); assert.equal(e164('555-0143'), '');
  const d = await draftText(db, c, ctxOf(), { to: '618-555-0143', text: 'Hey Pat, quick follow-up.' });
  assert.equal(d.card, 'send:1'); assert.equal(posted.length, 0, 'drafting sends nothing');
  assert.equal((d.data as any).from, '+15555550100', 'from the Close number that can text');
  await assert.rejects(draftText(db, c, ctxOf({ owner: false }), { to: '+16185550143', text: 'hi there' }), /Alex's own chat/);
  await assert.rejects(draftText(db, c, ctxOf({ asked: true }), { to: '+16185550143', text: 'hi there' }), /Alex's own chat/);
  await assert.rejects(draftText(db, c, ctxOf({ agent: 'Scribe' }), { to: '+16185550143', text: 'hi there' }), /Ada's, Cole's, Echo's and Atlas's/);
  await assert.rejects(draftText(db, c, ctxOf(), { to: '+16185550999', text: 'hi there' }), /no Close lead has \+16185550999/, 'only a number on a Close lead');
  await assert.rejects(draftText(db, c, ctxOf(), { to: '+16185550999', text: 'hi there', lead_id: 'lead_p1' }), /not a phone number on that Close lead/);
  await assert.rejects(draftText(db, c, ctxOf(), { to: 'call me', text: 'hi there' }), /one phone number/);

  const ownerC = await login(OWNER, PW); const memberC = await login(MEMBER, MEMBER_PW);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: memberC, body: {} })).status, 403, 'a member cannot send');
  const v = await call('GET', '/hq/api/chat/sends/1', { cookie: ownerC });
  assert.equal(v.body.via, 'sms'); assert.equal(v.body.email.to, '+16185550143'); assert.equal(v.body.email.leadName, 'Example Co');
  const s = await call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: { subject: '', body: 'Hey Pat, quick follow-up on the agreement.' } });
  assert.equal(s.status, 200, JSON.stringify(s.body)); assert.equal(s.body.status, 'sent');
  assert.deepEqual(posted, [{ lead_id: 'lead_p1', direction: 'outbound', status: 'outbox', local_phone: '+15555550100', remote_phone: '+16185550143', text: 'Hey Pat, quick follow-up on the agreement.' }]);
  assert.equal((await call('POST', '/hq/api/chat/sends/1/send', { cookie: ownerC, body: {} })).status, 409, 'sent once');
  assert.equal(posted.length, 1);
  // A From that is not one of the Close texting numbers is refused.
  await draftText(db, c, ctxOf(), { to: '+16185550143', text: 'Second one.' });
  assert.equal((await call('POST', '/hq/api/chat/sends/2/send', { cookie: ownerC, body: { body: 'Second one.', from: '+15555550199' } })).status, 400);
  // A failed text says why and is never retried by itself.
  failSend = true;
  const f = await sendDraft(db, c, 2, 'Alex');
  assert.equal((f.view as any).status, 'failed'); assert.match((f.view as any).result, /HTTP 400/);
  assert.equal((await sendDraft(db, c, 2, 'Alex')).status, 409);
});
