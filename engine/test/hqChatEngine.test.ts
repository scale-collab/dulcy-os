// HQ chat engine / n8n / Close / chat-history read tools (Alex 2026-11-30: "Riley should have access to the engine ...
// Don't limit it again."). Read-only, secrets never shown, owner/member rules. Fake data only; no live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import {
  SQL_BLOCKED, sqlRefusal, redactText, scrubDeep, engineJob, engineErrors, engineQueue, engineLogs, engineDeploy, engineSql, n8nExecutions, n8nWorkflows, n8nId, chatSearch, _setChatN8nFetch,
} from '../src/hq/chatEngine.js';
import { closeLookup, _setChatCloseFetch } from '../src/hq/chatClose.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { upsertUser } from '../src/hq/auth.js';
import { WRITE_TOOL_NAMES } from '../src/hq/chatWrites.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const owner = { owner: true }, member = { owner: false };
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), knowledgeDir: REPO, airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}

// ---------- pure ----------
test('redaction: key-shaped values and secret-named keys are hidden', () => {
  const t = redactText('Authorization: Bearer abc.def api_key=sk-live-1234567890abcdefgh token: "zzz" pat1234567890ABCD.0123456789abcdef0123456789 12|abcdefghijklmnopqrstuvwxyz0123456789 postgres://u:pw@h/db');
  assert.ok(!/abc\.def|sk-live-1234|zzz|0123456789abcdef0123|abcdefghijklmnopqrstuvwxyz0123456789|:pw@/.test(t), t);
  const d = scrubDeep({ apiKey: 'k1', password: 'p', nested: { webhook_secret: 's', note: 'fine', list: Array.from({ length: 30 }, (_, i) => i) }, ok: 'Campaign 607' }) as any;
  assert.equal(d.apiKey, '[hidden]'); assert.equal(d.password, '[hidden]'); assert.equal(d.nested.webhook_secret, '[hidden]');
  assert.equal(d.nested.note, 'fine'); assert.equal(d.ok, 'Campaign 607');
  assert.equal(d.nested.list.length, 21, '20 items + "…10 more"');
});

test('engine_sql (pure): SELECT only, one statement, no system tables, never the secrets tables', () => {
  const allowed = ['jobs', 'steps', 'events', 'campaign_plans', 'hq_chat_messages'];
  assert.equal(sqlRefusal('SELECT id, kind FROM jobs WHERE status = \'failed\'', allowed), null);
  assert.equal(sqlRefusal('WITH f AS (SELECT * FROM jobs) SELECT count(*) FROM f JOIN steps s ON s.job_id = f.id', allowed), null);
  assert.equal(sqlRefusal("SELECT 'drop table; update' AS x FROM jobs", allowed), null, 'words inside strings are fine');
  assert.match(sqlRefusal('DELETE FROM jobs', allowed)!, /only SELECT/);
  assert.match(sqlRefusal('SELECT 1; DROP TABLE jobs', allowed)!, /one statement/);
  assert.match(sqlRefusal('WITH x AS (DELETE FROM jobs RETURNING *) SELECT * FROM x', allowed)!, /DELETE/);
  assert.match(sqlRefusal('SELECT * INTO t2 FROM jobs', allowed)!, /INTO/);
  assert.match(sqlRefusal('SELECT pg_read_file(\'/etc/passwd\')', allowed)!, /system/);
  assert.match(sqlRefusal('SELECT * FROM information_schema.tables', allowed)!, /system/);
  assert.match(sqlRefusal('SELECT * FROM pg_catalog.pg_user', allowed)!, /system/);
  assert.match(sqlRefusal('SELECT current_setting(\'x\')', allowed)!, /system/);
  assert.match(sqlRefusal('SELECT 1 -- x', allowed)!, /comments/);
  for (const t of ['hq_users', 'hq_sessions', 'hook_secrets', 'oauth_tokens', 'hq_plaid_items', 'hq_portal_codes', 'hq_gmail']) {
    assert.ok(SQL_BLOCKED.includes(t), t);
    assert.match(sqlRefusal(`SELECT * FROM jobs j WHERE j.id IN (SELECT 1 FROM ${t})`, allowed)!, /never readable/, t);
  }
  assert.match(sqlRefusal('SELECT * FROM mystery', allowed)!, /unknown table mystery/);
});

// ---------- DB ----------
beforeEach(async () => {
  if (skip) return;
  await db.query(`TRUNCATE jobs, events, hq_chat_messages, hq_chat_threads RESTART IDENTITY CASCADE`);
  await db.query(`INSERT INTO jobs (kind, record_id, status, input, error, result, dry_run, updated_at) VALUES
    ('leadlist.verify', 'recLL000000000001', 'failed', '{"listName":"Acme TX","apiKey":"mv-secret-123"}', 'MillionVerifier HTTP 402: credits; Bearer abcdefghijkl', null, false, now()),
    ('leadlist.verify', 'recLL000000000002', 'failed', '{}', 'MillionVerifier HTTP 402 again', null, false, now()),
    ('ledger.check', 'recX0000000000001', 'failed', '{}', 'Xero refused', null, false, now()),
    ('campaign.launch', 'recCA000000000607', 'queued', '{}', null, null, true, now())`);
  await db.query(`INSERT INTO steps (job_id, step_key, status, error) VALUES (1, 'upload', 'failed', 'HTTP 402')`);
  await db.query(`INSERT INTO events (job_id, level, message, data) VALUES (1, 'error', 'verify failed: credits', '{"token":"tok-zzz"}'), (null, 'warn', 'airtable 429 backing off', null)`);
});

test('engine_job / errors / queue / logs / deploy: real rows, secrets hidden, members never see Ledger jobs', { skip }, async () => {
  const j = await engineJob(db, owner, { id: 1 });
  const d = j.data as any;
  assert.equal(d.kind, 'leadlist.verify'); assert.equal(d.status, 'failed');
  assert.equal(d.input.listName, 'Acme TX'); assert.equal(d.input.apiKey, '[hidden]');
  assert.match(d.error, /HTTP 402/); assert.ok(!/abcdefghijkl/.test(d.error));
  assert.equal(d.steps[0].step, 'upload');
  assert.match(d.log[0].message, /credits/); assert.ok(!JSON.stringify(d.log).includes('tok-zzz'));
  await assert.rejects(engineJob(db, member, { id: 3 }), /no engine job 3/, 'a Ledger job is the owner\'s');
  assert.equal(((await engineJob(db, owner, { id: 3 })).data as any).kind, 'ledger.check');

  const e = await engineErrors(db, owner, { hours: 24 });
  assert.deepEqual((e.data as any).groups.map((g: any) => [g.kind, g.count]).sort(), [['leadlist.verify', 2], ['ledger.check', 1]]);
  assert.deepEqual(((await engineErrors(db, member, {})).data as any).groups.map((g: any) => g.kind), ['leadlist.verify']);
  const q = await engineQueue(db, owner);
  assert.deepEqual((q.data as any).now, [{ kind: 'campaign.launch', status: 'queued', count: 1 }]);
  const l = await engineLogs(db, owner, { search: 'airtable 429' });
  assert.deepEqual((l.data as any[]).map((x) => x.message), ['airtable 429 backing off']);
  const dep = await engineDeploy(db, { engineCommit: '' });
  assert.match((dep.data as any).running_commit, /UNKNOWN/);
});

test('engine_sql: owner only, READ ONLY transaction, blocked tables refused, rows capped', { skip }, async () => {
  const r = await engineSql(db, owner, { query: "SELECT kind, count(*) AS n FROM jobs WHERE status='failed' GROUP BY kind ORDER BY kind" });
  assert.deepEqual((r.data as any).rows, [{ kind: 'leadlist.verify', n: '2' }, { kind: 'ledger.check', n: '1' }]);
  await assert.rejects(engineSql(db, member, { query: 'SELECT 1 FROM jobs' }), /owner only/);
  await assert.rejects(engineSql(db, owner, { query: 'SELECT email, password_hash FROM hq_users' }), /never readable/);
  await assert.rejects(engineSql(db, owner, { query: "SELECT nextval('jobs_id_seq') FROM jobs" }), /read-only transaction/, 'even a write hidden in a function is refused by Postgres');
  const one = await engineSql(db, owner, { query: 'SELECT id, input FROM jobs ORDER BY id', limit: 1 });
  assert.equal((one.data as any).rows.length, 1); assert.equal((one.data as any).more, true);
  assert.equal((one.data as any).rows[0].input.apiKey, '[hidden]');
  assert.equal(Number((await db.query(`SELECT count(*) FROM jobs`)).rows[0].count), 4, 'nothing changed');
});

test('chat_search: every agent\'s chats, owner only', { skip }, async () => {
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const th = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ((SELECT id FROM hq_users WHERE email='alex@dulcy.io'), 'Riley', 'user', 'n8n') RETURNING id`)).rows[0].id);
  await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, sources, tools) VALUES ($1, 'assistant', 'Riley', 'The Reply Sync workflow failed at the Airtable node', '[]', '[]')`, [th]);
  const r = await chatSearch(db, owner, { search: 'reply sync' });
  assert.deepEqual((r.data as any[]).map((x) => [x.agent, x.chat]), [['Riley', th]]);
  await assert.rejects(chatSearch(db, member, { search: 'reply' }), /owner only/);
});

// ---------- n8n and Close (fake HTTP) ----------
test('n8n_executions / n8n_workflows: GET only, errors and failing node, secrets hidden', async () => {
  const calls: string[] = [];
  _setChatN8nFetch((async (u: string, init: any) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(u).pathname}${new URL(u).search}`);
    const p = new URL(u).pathname;
    if (p.endsWith('/executions')) return new Response(JSON.stringify({ data: [{ id: 901, workflowId: 'wf1', workflowData: { name: 'Reply Sync' }, status: 'error', startedAt: '2026-11-30T10:00:00Z' }] }));
    if (p.endsWith('/executions/901')) return new Response(JSON.stringify({ id: 901, workflowId: 'wf1', status: 'error', data: { resultData: { lastNodeExecuted: 'Airtable', error: { message: 'Invalid token xyz: api_key=abc123', node: { name: 'Airtable' } }, runData: { Webhook: [], Airtable: [] } } } }));
    if (p.endsWith('/workflows')) return new Response(JSON.stringify({ data: [{ id: 'wf1', name: 'Reply Sync', active: true }, { id: 'wf2', name: 'Content', active: false }] }));
    return new Response('{}', { status: 404 });
  }) as any);
  const c = { n8nApiKey: 'n8n-key', n8nBaseUrl: 'https://n8n.test' };
  const list = await n8nExecutions(c, {});
  assert.deepEqual((list.data as any[]).map((x) => [x.id, x.workflow]), [['901', 'Reply Sync']]);
  const one = await n8nExecutions(c, { execution_id: '901' });
  assert.equal((one.data as any).error.node, 'Airtable');
  assert.ok(!/abc123/.test((one.data as any).error.message));
  const wf = await n8nWorkflows(c, { search: 'reply' });
  assert.equal(n8nId('cZtV7nPH2rZhwpDWgR_ak'), 'cZtV7nPH2rZhwpDWgR_ak');
  assert.equal(n8nId('4Pqs-o083SAtUf-LWgMI8/../x'), '4Pqs-o083SAtUf-LWgMI8x', 'keeps - and _, drops path characters');
  assert.deepEqual((wf.data as any[]).map((w) => w.name), ['Reply Sync']);
  assert.ok(calls.every((x) => x.startsWith('GET ')), calls.join());
  await assert.rejects(n8nExecutions({ n8nApiKey: '', n8nBaseUrl: 'x' }, {}), /not connected/);
  _setChatN8nFetch(undefined);
});

test('close_lookup: search, lead conversation; members see no deal values; GET only', async () => {
  const calls: string[] = [];
  _setChatCloseFetch((async (u: string, init: any) => {
    const x = new URL(u); calls.push(`${init?.method ?? 'GET'} ${x.pathname}`);
    if (x.pathname.endsWith('/lead/') && x.searchParams.get('query')) return new Response(JSON.stringify({ data: [{ id: 'lead_abc', display_name: 'Acme Roofing', status_label: 'Potential', contacts: [{ name: 'Jane Roe', emails: [{ email: 'jane@acme.co' }] }] }] }));
    if (x.pathname.endsWith('/lead/lead_abc/')) return new Response(JSON.stringify({ id: 'lead_abc', display_name: 'Acme Roofing', contacts: [{ name: 'Jane Roe', emails: [{ email: 'jane@acme.co' }] }], opportunities: [{ id: 'oppo_1', lead_id: 'lead_abc', status_label: 'Proposal', status_type: 'active', value: 300000, value_period: 'monthly' }] }));
    if (x.pathname.endsWith('/activity/')) return new Response(JSON.stringify({ data: [{ id: 'acti_1', _type: 'Email', date_created: '2026-11-29T15:00:00Z', direction: 'incoming', subject: 'Re: proposal', body_text: 'Looks good, can we start Monday?' }, { id: 'acti_2', _type: 'SMS', date_created: '2026-11-28T15:00:00Z', direction: 'outgoing', text: 'Sent the proposal' }] }));
    return new Response('{}', { status: 404 });
  }) as any);
  const c = { closeApiKey: 'close-key' };
  const s = await closeLookup(c, owner, { search: 'acme' });
  assert.deepEqual((s.data as any).leads.map((l: any) => [l.id, l.name, l.emails[0]]), [['lead_abc', 'Acme Roofing', 'jane@acme.co']]);
  const conv = await closeLookup(c, owner, { lead_id: 'lead_abc' });
  assert.deepEqual((conv.data as any).activities.map((a: any) => [a.type, a.direction, a.text]), [['Email', 'incoming', 'Looks good, can we start Monday?'], ['SMS', 'outgoing', 'Sent the proposal']]);
  assert.equal((conv.data as any).opportunities[0].value, 3000);
  const m = await closeLookup(c, member, { lead_id: 'lead_abc' });
  assert.ok(!('value' in (m.data as any).opportunities[0]), 'no deal value for members');
  assert.ok(calls.every((x) => x.startsWith('GET ')), calls.join());
  await assert.rejects(closeLookup({ closeApiKey: undefined }, owner, { search: 'x' }), /not connected/);
  _setChatCloseFetch(undefined);
});

test('chat: who gets which tool (Alex 2026-12-02: every agent reads the engine and Close; engine_sql + chat_search owner only)', { skip }, async () => {
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
  const idOf = async (e: string) => Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [e])).rows[0].id);
  const alex = { id: await idOf('alex@dulcy.io'), email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const josh = { id: await idOf('josh@dulcy.io'), email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };
  const seen: string[][] = [];
  const model: ChatModel = async (_s, _v, _m, tools) => { seen.push(tools.map((t) => t.name)); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  const at = { list: async () => [] } as any;
  const ask = async (user: any, agent: any) => { await chatTurn({ db, cfg: cfg(), at, model, user }, { agent, message: 'hi' }); return seen.at(-1)!; };
  const rileyAlex = await ask(alex, 'Riley');
  for (const t of ['engine_job', 'engine_errors', 'engine_queue', 'engine_logs', 'engine_deploy', 'n8n_executions', 'n8n_workflows', 'engine_sql', 'chat_search', 'airtable_lookup']) assert.ok(rileyAlex.includes(t), t);
  assert.ok(rileyAlex.includes('close_lookup'), 'every agent reads Close');
  const rileyJosh = await ask(josh, 'Riley');
  assert.ok(rileyJosh.includes('engine_job') && !rileyJosh.includes('engine_sql') && !rileyJosh.includes('chat_search'));
  const cole = await ask(alex, 'Cole');
  assert.ok(cole.includes('close_lookup') && cole.includes('engine_job'), 'every agent reads the engine');
  const scribe = await ask(josh, 'Scribe');
  assert.ok(scribe.includes('engine_job') && scribe.includes('close_lookup') && !scribe.some((t) => /^engine_sql$|chat_search/.test(t)), `a member: no engine_sql, no chat_search: ${scribe.join()}`);
  // Cole's contract tools (2026-12-03) only make a Decision card; the contract is written on Alex's Approve.
  const { CONTRACT_TOOL_NAMES } = await import('../src/hq/contractActions.js');
  for (const t of CONTRACT_TOOL_NAMES) assert.ok(cole.includes(t), `Cole in Alex's chat has ${t}`);
  assert.ok(!rileyAlex.some((t) => CONTRACT_TOOL_NAMES.includes(t)), 'only Cole has the contract tools');
  assert.ok(![...rileyAlex, ...cole].filter((t) => !WRITE_TOOL_NAMES.includes(t) && !CONTRACT_TOOL_NAMES.includes(t)).some((t) => /send|update|create|write|delete/.test(t)), 'no write tools among the read tools (beyond the safe writes, 2026-11-30)');
});

test('chat: a long answer cut by the length limit is continued, not returned cut off (Alex 2026-12-07)', { skip }, async () => {
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const id = Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id);
  const alex = { id, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const at = { list: async () => [] } as any;
  const run = async (chunks: string[]) => {
    let i = 0; const asks: string[] = [];
    const model: ChatModel = async (_s, _v, m) => {
      const last = m.at(-1); asks.push(JSON.stringify(last?.content ?? ''));
      const t = chunks[i++] ?? '';
      return { content: [{ type: 'text', text: t }], stop_reason: i < chunks.length ? 'max_tokens' : 'end_turn' } as any;
    };
    const r = await chatTurn({ db, cfg: cfg(), at, model, user: alex }, { agent: 'Scribe', message: 'rewrite both campaigns' });
    return { text: r.reply.text, asks };
  };
  const a = await run(['Email 1: Hey there,\n', 'Email 2: here is ', 'the rest.']);
  assert.equal(a.text, 'Email 1: Hey there,\nEmail 2: here is the rest.');
  assert.match(a.asks[1], /Continue exactly where you stopped/);
  assert.doesNotMatch(a.text, /cut short/);
  // Still cut after MAX_CONTINUES: it says so plainly.
  const { MAX_CONTINUES } = await import('../src/hq/chat.js');
  const b = await run(Array.from({ length: MAX_CONTINUES + 2 }, (_, k) => `part${k} `));
  assert.match(b.text, /^part0 part1 part2 part3\n/);
  assert.match(b.text, /cut short: the length limit was reached even after continuing/);
});
