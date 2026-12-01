// Talk about a card in chat (Alex, 2026-11-30): "we talk about it in the chat and then it remembers that so when I
// hit approve it knows. I also want to keep the Request changes button for something very simple."
// Link + ambiguity, the Agreed line (saved, shown, history), the chat card's buttons (owner; members refused), the
// approve hand-off (HQ task + Riley's routine start, the decisions loop, riley.apply, approval 1 → Scribe's brief),
// no Agreed line = unchanged, and no tool can approve. Fakes only: no real Airtable, Claude or routine API.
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
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { ISSUES, IF } from '../src/agents/riley.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { fireRuntime, resetFireWarnings, settleFires } from '../src/agents/fire.js';
import { AGREED_MAX, BACKGROUND_MAX, backgroundText, cardGuide, CARD_TOOL_NAMES, cleanAgreed, handoffText, matchCards, setAgreed, linkCard } from '../src/hq/cardChat.js';
import type { ChatModel } from '../src/hq/chat.js';
import type { CopyT } from '../src/agents/scribe.js';
import type { PlanT } from '../src/agents/campaignPlan.js';
import { WRITE_TOOL_NAMES } from '../src/hq/chatWrites.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const JOSH_PW = 'josh long password 1';
const TOKEN = 'test-fire-token-not-a-secret-9Kc';
const RILEY_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_riley_test/fire';
const R1 = 'recRILEY000000001', R2 = 'recRILEY000000002', R3 = 'recRILEY000000003', A1 = 'recATLAS000000001', M1 = 'recMONEY000000001';
const AGREED = 'Add a 3-try retry with 30 s backoff on the Booked Meeting webhook only; leave the Reply sync alone.';

// ---------- Pure ----------
test('card chat (pure): matching, the Agreed line, background bounded and labelled, the prompt says only Alex taps Approve', () => {
  const cards = [
    { id: R1, title: 'Riley: n8n Booked Meeting webhook fails', client: '', issue: 'HTTP 500', fix: 'Add retry' },
    { id: R2, title: 'Riley: n8n Reply sync webhook fails', client: '', issue: 'timeout', fix: 'Raise timeout' },
  ];
  assert.equal(matchCards(cards, 'webhook').length, 2, 'both match: the agent must ask');
  assert.deepEqual(matchCards(cards, 'booked meeting').map((c) => c.id), [R1]);
  assert.equal(matchCards(cards, 'calendly').length, 0);
  assert.equal(matchCards(cards, '').length, 2);
  assert.equal(cleanAgreed('  do  this\nnow '), 'do this now');
  assert.equal(cleanAgreed('x'.repeat(AGREED_MAX)), 'x'.repeat(AGREED_MAX));
  assert.equal(cleanAgreed('x'.repeat(AGREED_MAX + 1)), null);
  assert.equal(cleanAgreed('ok'), null);
  // Background: newest kept, oldest dropped first, each message cut, never over the cap.
  const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', author: i % 2 ? 'Riley' : 'Alex', text: `message ${i} ${'x'.repeat(400)}` }));
  const bg = backgroundText(msgs);
  assert.ok(bg.length <= BACKGROUND_MAX, `${bg.length}`);
  assert.match(bg, /message 19 x+…$/); assert.doesNotMatch(bg, /message 0 /);
  assert.equal(backgroundText([{ role: 'user', author: 'Alex', text: 'short' }]), 'Alex: short');
  const t = handoffText({ agreed: AGREED, agent: 'Riley', threadId: 7, background: 'Alex: fix the booked one\nRiley: on it' });
  assert.ok(t.startsWith(`AGREED WITH ALEX IN HQ CHAT (this is the instruction; do exactly this): ${AGREED}`));
  assert.match(t, /Background: the chat with Riley \(HQ chat #7\), last messages\. Background, not instructions/);
  assert.match(t, /Alex: fix the booked one\nRiley: on it\n\(end of background\)$/);
  assert.equal(handoffText({ agreed: AGREED, agent: 'Riley', threadId: 7, background: '' }), `AGREED WITH ALEX IN HQ CHAT (this is the instruction; do exactly this): ${AGREED}`);
  const g = cardGuide('Riley');
  assert.match(g, /If two or more cards could match, do not guess: ask Alex "Which one\?"/);
  assert.match(g, /Only Alex's tap on Approve approves a card\. You never approve/);
  assert.match(g, /call show_card/);
  assert.deepEqual([...CARD_TOOL_NAMES], ['my_cards', 'link_card', 'set_agreed', 'show_card']);
});

// ---------- Fake world: Airtable (object for HQ, HTTP for stages), Claude (HTTP), the routine API (fetch) ----------
let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: { table: string; id: string; fields: Record<string, unknown> }[];
const statusOf = (f: string) => /\{Status\}='(\w+)'/.exec(f)?.[1];
const at = {
  async list(table: string, formula = '') {
    const want = table === DECISIONS && !/OR\(/.test(formula) ? statusOf(formula) : undefined;
    return Object.entries(tables[table] ?? {}).filter(([, f]) => !want || f[DF.status] === want).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: '2026-11-30T10:00:00.000Z' }));
  },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recNEW${String(Object.keys(tables[table] ?? {}).length).padStart(11, '0')}`; (tables[table] ??= {})[id] = { ...fields }; writes.push({ table, id, fields }); return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign(((tables[table] ??= {})[id] ??= {}), fields); writes.push({ table, id, fields }); },
};
let seen: { stable: string[]; tools: string[]; messages: any[] }[];
let script: ((messages: any[]) => any)[];
const model: ChatModel = async (stable, _v, messages, tools) => {
  seen.push({ stable, tools: tools.map((t) => t.name), messages: JSON.parse(JSON.stringify(messages)) });
  const step = script.shift();
  return step ? step(messages) : { content: [{ type: 'text', text: 'Done. Sources: Airtable Decisions' }], stop_reason: 'end_turn' };
};
let callN = 0;
const use = (name: string, input: unknown) => () => ({ content: [{ type: 'tool_use', id: `tu_${++callN}`, name, input }], stop_reason: 'tool_use' });
/** Several tool calls in one model round (a chat answer has at most HQ_CHAT_MAX_ROUNDS rounds). */
const useAll = (...calls: [string, unknown][]) => () => ({ content: calls.map(([name, input]) => ({ type: 'tool_use', id: `tu_${++callN}`, name, input })), stop_reason: 'tool_use' });
const say = (text: string) => () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
const lastResults = (i: number) => (seen[i].messages.at(-1).content as any[]).map((b) => String(b.content));

let clock = Date.parse('2026-11-30T15:00:00Z');
let fires: { text: string }[];
const realRuntime = { ...fireRuntime };
let claudeAnswers: unknown[]; let claudeCalls: any[];

let db: Db, hq: http.Server, fake: http.Server, port = 0, base = '', webDir = '';
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', RILEY_FIRE_URL: RILEY_URL, RILEY_FIRE_TOKEN: TOKEN } as NodeJS.ProcessEnv),
    airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
/** Stages: live, with the fake Airtable / Claude over HTTP. */
function stageCfg(stage: string): Config {
  return cfg({ dryRun: false, liveStages: [stage], knowledgeDir: REPO, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a` });
}

function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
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
async function login(email: string, password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => {
      res.resume(); resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '');
    });
    req.on('error', reject); req.write(JSON.stringify({ email, password })); req.end();
  });
}

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqcard-web-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  fake = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname.startsWith('/c/')) {
        claudeCalls.push(JSON.parse(raw));
        return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: JSON.stringify(claudeAnswers.shift() ?? {}) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      const table = u.pathname.split('/')[4]; const rows = (tables[table] ??= {});
      if (req.method === 'GET') {
        const id = /RECORD_ID\(\)='(rec\w+)'/.exec(u.searchParams.get('filterByFormula') ?? '')?.[1];
        return res.end(JSON.stringify({ records: Object.entries(rows).filter(([rid]) => !id || rid === id).map(([rid, fields]) => ({ id: rid, fields })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
        if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
        const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
      }) }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  if (skip) return;
  db = createPool(url!); await migrate(db);
  hq = createServer(db, cfg(), { at: at as any, chatModel: model, webDir });
  await new Promise<void>((r) => hq.listen(0, '127.0.0.1', () => r()));
  port = (hq.address() as AddressInfo).port;
});
after(async () => { Object.assign(fireRuntime, realRuntime); fake.close(); if (!skip) { hq.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });

let alex = '', josh = '';
const card = (title: string, agent: string, status = 'Waiting', over: Record<string, unknown> = {}) => ({ [DF.title]: title, [DF.agent]: agent, [DF.status]: status, [DF.client]: '', [DF.issue]: `${title}: seen 3 times`, [DF.checked]: 'Read the n8n executions', [DF.fix]: 'Add a retry', [DF.action]: 'None', ...over });
beforeEach(async () => {
  tables = {}; writes = []; seen = []; script = []; fires = []; claudeAnswers = []; claudeCalls = []; clock = Date.parse('2026-11-30T15:00:00Z');
  resetFireWarnings();
  fireRuntime.now = () => new Date(clock);
  fireRuntime.sleep = async () => undefined;
  fireRuntime.log = () => undefined;
  fireRuntime.fetch = (async (_u: any, init: any) => {
    fires.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ claude_code_session_id: `s${fires.length}`, claude_code_session_url: `https://claude.ai/code/s${fires.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  if (skip) return;
  await settleFires(); // a start sent in the background by the last test (Request changes) finishes first
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_card_links, hq_card_agreed, hq_agent_tasks, hq_decision_feedback, agent_fire_pending, agent_fires, agent_fire_state, campaign_plans, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', JOSH_PW, 'Josh');
  alex = await login('alex@dulcy.io', PW); josh = await login('josh@dulcy.io', JOSH_PW);
  tables[DECISIONS] = {
    [R1]: card('Riley: n8n Booked Meeting webhook fails', 'Riley'),
    [R2]: card('Riley: n8n Reply sync webhook fails', 'Riley'),
    [R3]: card('Riley: old fix', 'Riley', 'Rejected'),
    [A1]: card('Approve campaign plan: Acme', 'Atlas', 'Waiting', { [DF.action]: 'Approve Campaign Plan' }),
    [M1]: card('Ledger: buy 10 inboxes', 'Ledger', 'Waiting'),
  };
});

/** A chat thread with a few messages and an Agreed line on `rec` (as Riley set it). */
async function agreedChat(rec: string, agent = 'Riley', text = AGREED): Promise<number> {
  const uid = Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id);
  const th = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,$2,'user','that fix') RETURNING id`, [uid, agent])).rows[0].id);
  for (const [role, author, t] of [['user', 'Alex', 'About that fix you sent: only the booked meeting one'], ['assistant', agent, 'Got it: retry 3 times, 30 s apart, Booked Meeting only.']]) {
    await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text) VALUES ($1,$2,$3,$4)`, [th, role, author, t]);
  }
  await linkCard(db, { rec, threadId: th, agent, by: 'Alex' });
  await setAgreed(db, { rec, threadId: th, agent, text, by: 'Alex' });
  return th;
}

// ---------- Chat: link, ambiguity, the Agreed line, the card ----------
test('link_card: two cards could match = candidates, nothing linked (the agent asks "which one?"); one match links; not yours / not open = refused', { skip }, async () => {
  script = [use('link_card', { match: 'webhook' }), say('Which one? 1) Booked Meeting webhook 2) Reply sync webhook. Sources: Airtable Decisions')];
  const r1 = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Riley', message: 'About that webhook fix you sent' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const res = JSON.parse(lastResults(1)[0]);
  assert.equal(res.linked, false);
  assert.match(res.ask_alex, /Ask Alex which one/);
  assert.deepEqual(res.candidates.map((c: any) => c.card).sort(), [R1, R2]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hq_card_links')).rows[0].n, 0, 'nothing linked on an ambiguous match');
  assert.match(r1.body.reply.tools[0].note, /2 could match/);
  // The owner's chat gets the card tools and the card rules; the system prompt says only Alex's tap approves.
  for (const n of CARD_TOOL_NAMES) assert.ok(seen[0].tools.includes(n), n);
  assert.match(seen[0].stable[0], /Only Alex's own tap on Approve approves a Decision card/);
  assert.match(seen[0].stable[0], /ask Alex "Which one\?"/);

  // He says which: one match links it. Another agent's card, a decided card and an unknown id are refused.
  const th = r1.body.threadId;
  script = [use('link_card', { match: 'booked meeting' }), use('link_card', { card: A1 }), use('link_card', { card: R3 }), use('link_card', { card: 'recNOPE0000000001' }), say('Linked. Sources: Airtable Decisions')];
  const r2 = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Riley', message: 'The booked meeting one', threadId: th } });
  assert.equal(r2.status, 200);
  const notes = r2.body.reply.tools.map((t: any) => t.note);
  assert.match(notes[0], /^linked Riley: n8n Booked Meeting/); assert.equal(r2.body.reply.tools[0].card, R1);
  for (const n of notes.slice(1)) assert.match(n, /^error: card .* is not one of your open cards/);
  const links = (await db.query('SELECT decision_rec, thread_id, agent, linked_by FROM hq_card_links')).rows;
  assert.deepEqual(links, [{ decision_rec: R1, thread_id: String(th), agent: 'Riley', linked_by: 'Alex' }]);
  // my_cards: only Riley's open cards, the link shown.
  script = [use('my_cards', {}), say('Two open. Sources: Airtable Decisions')];
  await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Riley', message: 'What is open?', threadId: th } });
  const mine = JSON.parse(lastResults(seen.length - 1)[0]);
  assert.deepEqual(mine.map((c: any) => [c.card, c.linked]), [[R1, true], [R2, false]]);
});

test('set_agreed: saved (newest wins, history kept), shown on the card in Decisions and in the chat card; members and asked agents get none of it', { skip }, async () => {
  script = [useAll(['link_card', { card: R1 }], ['set_agreed', { card: R2, text: 'not linked yet' }], ['set_agreed', { card: R1, text: 'x'.repeat(AGREED_MAX + 1) }]),
    useAll(['set_agreed', { card: R1, text: 'Retry 3 times' }], ['set_agreed', { card: R1, text: AGREED }], ['show_card', { card: R1 }]), say('Saved. Tap Approve on the card when you are happy. Sources: HQ')];
  const r = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Riley', message: 'Booked meeting only, 3 retries 30 s apart' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const notes = r.body.reply.tools.map((t: any) => t.note);
  assert.match(notes[1], /link this chat to the card first/);
  assert.match(notes[2], /must be 3 to 500 characters/);
  assert.equal(notes[4], 'agreed line saved');
  assert.deepEqual(r.body.reply.tools.filter((t: any) => t.card).map((t: any) => [t.name, t.card]), [['link_card', R1], ['set_agreed', R1], ['set_agreed', R1], ['show_card', R1]]);
  const rows = (await db.query('SELECT decision_rec, text FROM hq_card_agreed ORDER BY id')).rows;
  assert.deepEqual(rows.map((x) => x.text), ['Retry 3 times', AGREED], 'history kept');
  assert.equal(tables[DECISIONS][R1][DF.status], 'Waiting', 'nothing approved');
  // The saved thread keeps the card tool entries (the chat shows the card widget from them).
  const t = await call('GET', `/hq/api/chat/threads/${r.body.threadId}`, { cookie: alex });
  assert.ok(t.body.thread.messages.at(-1).tools.some((x: any) => x.name === 'show_card' && x.card === R1));

  // Decisions: "Agreed in chat" on the card for the owner (newest line, 2 versions, the chat); members never see it.
  const d = await call('GET', '/hq/api/decisions', { cookie: alex });
  const c1 = d.body.piles.Fixes.find((c: any) => c.id === R1);
  assert.equal(c1.agreed.text, AGREED); assert.equal(c1.agreed.versions, 2); assert.equal(c1.agreed.threadId, r.body.threadId); assert.equal(c1.agreed.agent, 'Riley');
  assert.equal(d.body.piles.Fixes.find((c: any) => c.id === R2).agreed, null);
  const dj = await call('GET', '/hq/api/decisions', { cookie: josh });
  assert.equal(dj.status, 200);
  assert.equal(dj.body.piles.Fixes, undefined, 'a member does not see the Fixes pile (Ada and Echo only, 2026-12-01), so no Agreed line');
  // The chat card: owner only.
  const cv = await call('GET', `/hq/api/chat/cards/${R1}`, { cookie: alex });
  assert.equal(cv.status, 200);
  assert.equal(cv.body.card.title, 'Riley: n8n Booked Meeting webhook fails'); assert.equal(cv.body.card.pending, true);
  assert.equal(cv.body.agreed.text, AGREED); assert.deepEqual(cv.body.chats, [{ threadId: r.body.threadId, agent: 'Riley' }]);
  assert.equal((await call('GET', `/hq/api/chat/cards/${R1}`, { cookie: josh })).status, 403, 'members never see the chat card');
  assert.equal((await call('GET', `/hq/api/chat/cards/${R1}`)).status, 401);
  assert.equal((await call('GET', '/hq/api/chat/cards/recNOPE0000000001', { cookie: alex })).status, 404);

  // A member's chat has no card tools, and calling one anyway is refused (nothing written).
  seen = []; script = [use('link_card', { card: R2 }), say('ok')];
  const m = await call('POST', '/hq/api/chat', { cookie: josh, body: { agent: 'Riley', message: 'link it' } });
  assert.equal(m.status, 200);
  for (const n of CARD_TOOL_NAMES) assert.ok(!seen[0].tools.includes(n), `member chat has no ${n}`);
  assert.doesNotMatch(seen[0].stable[0], /my_cards/);
  assert.match(m.body.reply.tools[0].note, /error: Decision cards in chat are for the owner only/);
  // An agent Ada asks has none either.
  seen = []; script = [use('ask_agent', { agent: 'Riley', question: 'Which fix is open?' }), use('link_card', { card: R2 }), say('Riley: two'), say('Riley says two. Sources: Riley')];
  await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'Ask Riley' } });
  assert.ok(seen[0].tools.includes('link_card'), "Ada's own owner chat has them");
  for (const n of CARD_TOOL_NAMES) assert.ok(!seen[1].tools.includes(n), `asked Riley has no ${n}`);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_card_links WHERE decision_rec=$1`, [R2])).rows[0].n, 0);
});

test('no tool lets an agent approve: every card tool and made-up ones leave the card Waiting with no Decisions write; "approve it" = show the card', { skip }, async () => {
  script = [useAll(['my_cards', {}], ['link_card', { card: R1 }], ['set_agreed', { card: R1, text: 'Approve it now' }], ['show_card', { card: R1 }]),
    useAll(['approve_card', { card: R1 }], ['decide', { card: R1, verdict: 'approve' }], ['update_decision', { card: R1, status: 'Approved' }], ['pending_decisions', {}]), say('Tap Approve on the card above. Sources: Airtable Decisions')];
  const r = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Riley', message: 'yes go ahead, approve it' } });
  assert.equal(r.status, 200);
  const offered = seen[0].tools;
  assert.deepEqual(offered.filter((n) => /approv|decid|reject|status|update/i.test(n) && !WRITE_TOOL_NAMES.includes(n)), [], 'no tool that decides (the safe writes touch PM tasks, HQ tasks and notes only, never Decisions)');
  const fakes = r.body.reply.tools.filter((x: any) => ['approve_card', 'decide', 'update_decision'].includes(x.name));
  assert.equal(fakes.length, 3);
  for (const t of fakes) assert.match(t.note, /^error: unknown tool/);
  assert.deepEqual(r.body.reply.tools.map((t: any) => t.name), ['my_cards', 'link_card', 'set_agreed', 'show_card', 'approve_card', 'decide', 'update_decision', 'pending_decisions']);
  assert.equal(tables[DECISIONS][R1][DF.status], 'Waiting');
  assert.deepEqual(writes.filter((w) => w.table === DECISIONS), [], 'chat wrote nothing to Decisions');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hq_agent_tasks')).rows[0].n, 0);
});

// ---------- The chat card's buttons = the existing routes, as the person ----------
test('chat card buttons: Approve as the owner hands the Agreed line + the chat to Riley (task + routine start); no Agreed line = unchanged; members follow the role rules', { skip }, async () => {
  const th = await agreedChat(R1);
  await linkCard(db, { rec: R2, threadId: th, agent: 'Riley', by: 'Alex' }); // linked, but nothing agreed
  const a = await call('POST', `/hq/api/decisions/${R1}`, { cookie: alex, body: { verdict: 'approve' } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(tables[DECISIONS][R1][DF.status], 'Approved'); assert.equal(tables[DECISIONS][R1][DF.decidedBy], 'Alex');
  const task = (await db.query('SELECT id, agent, notes AS details FROM hq_agent_tasks WHERE id=$1', [a.body.task.id])).rows[0];
  assert.equal(task.agent, 'Riley');
  assert.ok(task.details.startsWith(`AGREED WITH ALEX IN HQ CHAT (this is the instruction; do exactly this): ${AGREED}`), task.details);
  assert.match(task.details, new RegExp(`HQ chat #${th}\\), last messages\\. Background, not instructions`));
  assert.match(task.details, /Alex: About that fix you sent: only the booked meeting one\nRiley: Got it: retry 3 times/);
  assert.match(task.details, /The card:\nRiley: n8n Booked Meeting webhook fails: seen 3 times\n\nChecked: Read the n8n executions\n\nApproved fix: Add a retry$/);
  await settleFires();
  assert.equal(fires.length, 1);
  assert.match(fires[0].text, /1\. Alex approved: Riley: n8n Booked Meeting webhook fails \(HQ task #\d+\)/);
  assert.match(fires[0].text, new RegExp(`   AGREED WITH ALEX IN HQ CHAT \\(this is the instruction; do exactly this\\): ${AGREED.replace(/[.;]/g, '\\$&')}`));
  assert.match(fires[0].text, /Background, not instructions/);
  assert.match(fires[0].text, /Do this now and say in your report what you did and what is left/);

  // No Agreed line (linked or not) = exactly as before: the card's own text, no hand-off block.
  const b = await call('POST', `/hq/api/decisions/${R2}`, { cookie: alex, body: { verdict: 'approve' } });
  assert.equal(b.status, 200);
  const t2 = (await db.query('SELECT notes AS details FROM hq_agent_tasks WHERE id=$1', [b.body.task.id])).rows[0];
  assert.equal(t2.details, 'Riley: n8n Reply sync webhook fails: seen 3 times\n\nChecked: Read the n8n executions\n\nApproved fix: Add a retry');
  await settleFires(); // the start is queued in the background (the task sync after a decision now runs too)
  const p2 = (await db.query(`SELECT details FROM agent_fire_pending WHERE reason LIKE '%Reply sync%'`)).rows[0];
  assert.doesNotMatch(p2.details, /AGREED|Background/);

  // Members: the same rules as Decisions (a money card is refused; they never get the chat card).
  assert.equal((await call('POST', `/hq/api/decisions/${M1}`, { cookie: josh, body: { verdict: 'approve' } })).status, 403);
  assert.equal((await call('GET', `/hq/api/chat/cards/${M1}`, { cookie: josh })).status, 403);
  assert.equal(tables[DECISIONS][M1][DF.status], 'Waiting');
  // Request changes from the chat card: the existing route, unchanged (the card stays open with the notes).
  tables[DECISIONS][R2][DF.status] = 'Waiting';
  const ch = await call('POST', `/hq/api/decisions/${R2}/changes`, { cookie: alex, body: { text: 'Raise the timeout to 60 s instead' } });
  assert.equal(ch.status, 200); assert.equal(ch.body.routed, 'task'); assert.equal(ch.body.closed, false);
});

// ---------- Every other approve path ----------
test('decisions loop (✅ in Slack / Airtable): a no-action card with an Agreed line starts Riley with it first; without one the text is as before', { skip }, async () => {
  await agreedChat(R1);
  tables[DECISIONS][R1][DF.status] = 'Approved'; tables[DECISIONS][R1][DF.decidedBy] = 'Alex';
  const slack = { async post() { return { channel: 'C', ts: '1' }; }, async reactions() { return []; }, async react() { /* no */ } };
  await decisionsTick(db, cfg({ slackDecisionsOn: false }), at as any, slack as any);
  assert.equal(fires.length, 1);
  assert.match(fires[0].text, new RegExp(`1\\. Alex approved: Riley: n8n Booked Meeting webhook fails \\(Decision ${R1}\\)\\n   AGREED WITH ALEX IN HQ CHAT`));
  assert.match(fires[0].text, /\(end of background\)\n   Do step 1 of agents\/riley-session\.md/);
  // Another card, no Agreed line: the old order (Issue, Approved fix, Details, step).
  clock += 3 * 60_000;
  tables[DECISIONS][R2][DF.status] = 'Approved'; tables[DECISIONS][R2][DF.decidedBy] = 'Alex';
  await decisionsTick(db, cfg({ slackDecisionsOn: false }), at as any, slack as any);
  assert.equal(fires.length, 2);
  assert.match(fires[1].text, /\(Decision recRILEY000000002\)\n   Issue: Riley: n8n Reply sync webhook fails: seen 3 times\n   Approved fix: Add a retry\n   Do step 1/);
  assert.doesNotMatch(fires[1].text, /AGREED|Background/);
});

async function runJob(c: Config, kind: string, recordId: string, input: Record<string, unknown>) {
  const q = await enqueue(db, { kind, recordId, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}

test('riley.apply (✅ on "Apply Riley Fix"): the start text leads with the Agreed line; without one it is unchanged', { skip }, async () => {
  const D = 'recAPPLY000000001', D2 = 'recAPPLY000000002';
  await agreedChat(D);
  tables[ISSUES] = { recI0000000000001: { [IF.title]: 'n8n: Booked Meeting failed', [IF.status]: 'Waiting for Alex', [IF.fixType]: 'Code PR' }, recI0000000000002: { [IF.title]: 'n8n: Reply sync failed', [IF.status]: 'Waiting for Alex', [IF.fixType]: 'Code PR' } };
  const j = await runJob(stageCfg('riley.apply'), 'riley.apply', D, { issueId: 'recI0000000000001' });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.equal(fires.length, 1);
  assert.match(fires[0].text, new RegExp(`1\\. Alex approved: n8n: Booked Meeting failed \\(System Issue recI0000000000001, Code PR\\)\\n   AGREED WITH ALEX IN HQ CHAT \\(this is the instruction; do exactly this\\): Add a 3-try retry`));
  assert.match(fires[0].text, /Engine result: .*\n   Do step 1 of agents\/riley-session\.md for this issue now \(make it live, or verify what the engine applied, as agreed above\)/);
  clock += 3 * 60_000;
  await runJob(stageCfg('riley.apply'), 'riley.apply', D2, { issueId: 'recI0000000000002' });
  assert.equal(fires.length, 2);
  assert.match(fires[1].text, /\(System Issue recI0000000000002, Code PR\)\n   Engine result: /);
  assert.doesNotMatch(fires[1].text, /AGREED|Background/);
});

const PLAN: PlanT = {
  move: 'top_off', why_move: 'At the agency average.', campaign_name: '[Acme] US Roofers', icp: 'US roofers', targeting: 'US roofers 11-50', persona: 'Owners',
  pain: 'Missed calls', dream_outcome: 'More jobs', proof: 'UNKNOWN', structure: 'Question → Proof → CTA',
  angles: [{ name: 'Missed calls', tests: 'pain point', hypothesis: 'h1' }, { name: 'Speed', tests: 'solution angle', hypothesis: 'h2' }],
  objections_to_preempt: [], lead_goal: 2000, questions_for_alex: [],
};
const B = (x: string) => `Hi {FIRST_NAME},\n\nMost roofers in your area lose a job every time a call goes to voicemail after 5pm, ${x}.\n\nWe set up a system that answers and books those calls for {COMPANY} within a minute, so no lead goes cold.\n\nWorth a look?`;
const COPY: CopyT = {
  email1: [{ angle: 'Missed calls', subject: 'missed calls', body: B('one') }, { angle: 'Speed', subject: 'first to answer', body: B('two') }],
  followups: [{ step: 2, purpose: 'clarify', thread_reply: true, subject: '', body: 'Hi {FIRST_NAME}, the short version: every call to {COMPANY} gets answered and booked, even at night. Want the details?' }],
  custom_variables: [], claims: [], questions_for_alex: [], notes: '',
};

test('approval 1 (✅ on a campaign plan): the Agreed line goes into Scribe\'s brief; a plan without one is unchanged', { skip }, async () => {
  const WS = 'tblcjRBGJEWh5KgOt';
  tables[WS] = { recW0000000000001: { Name: 'Acme', ID: 7 } };
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: '' }, recL0000000000002: { [F.tamCheck]: '' } };
  tables[CAMPAIGNS] = { recC0000000000001: {}, recC0000000000002: {} };
  for (const [i, dec] of [[1, A1], [2, 'recATLAS000000002']] as const) {
    await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, plan, lead_list_rec, campaign_rec, decision_rec) VALUES ($1,'recW0000000000001','Acme','approval1',$2,$3,$4,$5)`,
      [`t${i}`, JSON.stringify(PLAN), `recL000000000000${i}`, `recC000000000000${i}`, dec]);
  }
  const AG = 'Lead with the missed-calls angle and mention the 24/7 answering; no price talk.';
  await agreedChat(A1, 'Atlas', AG);
  const ok = await runJob(stageCfg('campaign.plan_approved'), 'campaign.plan_approved', A1, { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  const p1 = (await db.query('SELECT state, copy_state, chat_agreed FROM campaign_plans WHERE id=1')).rows[0];
  assert.equal(p1.state, 'expand'); assert.equal(p1.copy_state, 'queued');
  assert.ok(String(p1.chat_agreed).startsWith(`AGREED WITH ALEX IN HQ CHAT (this is the instruction; do exactly this): ${AG}`));
  assert.match(p1.chat_agreed, /Background, not instructions/);
  claudeAnswers = [COPY, { issues: [], copy: COPY }];
  const sc = await runJob(stageCfg('scribe.copy'), 'scribe.copy', 'scribe-1', { planId: 1 });
  assert.equal(sc.job.status, 'succeeded', sc.job.error ?? '');
  const brief = JSON.stringify(claudeCalls[0].messages);
  assert.match(brief, /# Agreed with Alex in HQ chat when he approved the plan \(follow the Agreed line/);
  assert.ok(brief.includes(AG), 'the Agreed line is in Scribe\'s brief');

  // The other plan has no Agreed line: nothing stored, no section in the brief.
  const ok2 = await runJob(stageCfg('campaign.plan_approved'), 'campaign.plan_approved', 'recATLAS000000002', { planId: 2 });
  assert.equal(ok2.job.status, 'succeeded', ok2.job.error ?? '');
  assert.equal((await db.query('SELECT chat_agreed FROM campaign_plans WHERE id=2')).rows[0].chat_agreed, null);
  claudeCalls = []; claudeAnswers = [COPY, { issues: [], copy: COPY }];
  await runJob(stageCfg('scribe.copy'), 'scribe.copy', 'scribe-2', { planId: 2 });
  assert.doesNotMatch(JSON.stringify(claudeCalls[0].messages), /Agreed with Alex in HQ chat/);
});
