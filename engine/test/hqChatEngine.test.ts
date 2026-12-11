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
  n8nScan, scanMatcher, snippetAt, fitScan, scrubAll, SCAN_MAX_HITS,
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

// ---------- n8n_scan (Alex 2026-12-11: name search missed the workflows calling gpt-5 whose names don't say GPT) ----------
test('scan helpers (pure): words or /regex/, risky regex refused, snippet ~120 chars and redacted, answer trimmed to fit', () => {
  const w = scanMatcher('GPT-5');
  assert.deepEqual(w.find('the model is gpt-5-mini'), { index: 13, length: 5 });
  assert.equal(w.find('gpt-4o'), null);
  const r = scanMatcher('/gpt-5(\\.\\d)?/');
  assert.deepEqual(r.find('"model":"GPT-5.6"'), { index: 9, length: 7 }, 'regex, always case-insensitive');
  assert.throws(() => scanMatcher(''), /text/);
  assert.throws(() => scanMatcher('/(a+)+$/'), /nested repeat/);
  assert.throws(() => scanMatcher('/[/'), /bad regex/);
  const long = `${'x'.repeat(500)}gpt-5${'y'.repeat(500)}`;
  const sn = snippetAt(long, 500, 5);
  assert.ok(sn.includes('gpt-5') && sn.length <= 130 && sn.startsWith('…') && sn.endsWith('…'), sn);
  assert.ok(!/sk-live-ABCDEFGHIJKLMNOP/.test(snippetAt('auth api_key=sk-live-ABCDEFGHIJKLMNOP model gpt-5', 44, 5)));
  const whole = scrubAll({ code: `${'z'.repeat(2000)} gpt-5`, nested: { password: 'p', list: Array.from({ length: 40 }, (_, i) => i) } }) as any;
  assert.ok(whole.code.endsWith('gpt-5'), 'no 800-character cut (scrubDeep cuts)');
  assert.equal(whole.nested.password, '[hidden]'); assert.equal(whole.nested.list.length, 40);
  const fit = fitScan({ hits: Array.from({ length: 200 }, (_, i) => ({ i, s: 'x'.repeat(200) })) } as any, 5_000);
  assert.ok(JSON.stringify(fit).length <= 5_000 && fit.capped === true && fit.hits_listed === fit.hits.length && fit.hits.length >= 1);
});

test('n8n_scan: searches inside every workflow (names, types, parameters), pages with cursor, active only, GET only, secrets redacted, capped', async () => {
  const calls: string[] = [];
  const code = `// ${'long code '.repeat(200)}\nconst body = { model: 'gpt-5', temperature: 0 };`;
  const page1 = [
    { id: 'wfA_1-x', name: 'Reply Sync', active: true, nodes: [
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'reply' } },
      { name: 'Classify', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: { value: 'gpt-5' }, options: {} } },
    ] },
    { id: 'wfB', name: 'Content Flow', active: true, nodes: [
      { name: 'Call OpenAI', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://api.openai.test/v1/chat', headerParameters: { parameters: [{ name: 'Authorization', value: 'Bearer sk-proj-ABCDEFGHIJKLMNOPQRSTUV123456' }] }, jsonBody: '{"model":"gpt-5-mini","apiKey":"fake-key-123"}', apiKey: 'fake-key-456' } },
    ] },
  ];
  const page2 = [
    { id: 'wfC', name: 'GPT in the name only', active: true, nodes: [{ name: 'Set', type: 'n8n-nodes-base.set', parameters: { value: 'gpt-4o' } }] },
    { id: 'wfD', name: 'Weekly report', active: true, nodes: [{ name: 'Code', type: 'n8n-nodes-base.code', parameters: { jsCode: code } }] },
  ];
  const inactive = [{ id: 'wfE', name: 'Old flow', active: false, nodes: [{ name: 'GPT-5 node', type: 'n8n-nodes-base.set', parameters: {} }] }];
  _setChatN8nFetch((async (u: string, init: any) => {
    const x = new URL(u); calls.push(`${init?.method ?? 'GET'} ${x.pathname}${x.search}`);
    assert.equal(init?.headers?.['X-N8N-API-KEY'], 'n8n-test-key');
    if (!x.pathname.endsWith('/api/v1/workflows')) return new Response('{}', { status: 404 });
    if (x.searchParams.get('active') !== 'true') return new Response(JSON.stringify({ data: [...page1, ...page2, ...inactive], nextCursor: null }));
    return new Response(JSON.stringify(x.searchParams.get('cursor') === 'c2' ? { data: page2, nextCursor: null } : { data: page1, nextCursor: 'c2' }));
  }) as any);
  const c = { n8nApiKey: 'n8n-test-key', n8nBaseUrl: 'https://n8n.test/' };
  const r = await n8nScan(c, { text: 'gpt-5' });
  const d = r.data as any;
  assert.deepEqual(calls, ['GET /api/v1/workflows?limit=250&active=true', 'GET /api/v1/workflows?limit=250&active=true&cursor=c2']);
  assert.equal(d.workflows_scanned, 4);
  assert.deepEqual(d.hits.map((h: any) => [h.workflow, h.id, h.node, h.where]), [
    ['Reply Sync', 'wfA_1-x', 'Classify', 'parameters'],
    ['Content Flow', 'wfB', 'Call OpenAI', 'parameters'],
    ['Weekly report', 'wfD', 'Code', 'parameters'],
  ], 'found inside nodes, not by workflow name; a model deep in long code is found');
  assert.equal(d.hits_total, 3); assert.equal(d.workflows_with_hits, 3); assert.equal(d.capped, false);
  assert.ok(d.hits.every((h: any) => /gpt-5/i.test(h.snippet) && h.snippet.length <= 130 && h.active === true), JSON.stringify(d.hits));
  assert.equal(d.hits[0].type, '@n8n/n8n-nodes-langchain.lmChatOpenAi');
  const all = JSON.stringify(r);
  assert.ok(!/sk-proj-ABCDEF|fake-key-123|fake-key-456/.test(all), all);
  assert.match(r.note, /3 hits in 3 of 4 workflows/);
  // A node type, a regex, and inactive workflows on request.
  assert.deepEqual(((await n8nScan(c, { text: 'langchain.lmChatOpenAi' })).data as any).hits.map((h: any) => h.where), ['node type']);
  assert.deepEqual(((await n8nScan(c, { text: '/gpt-5-mini/' })).data as any).hits.map((h: any) => h.id), ['wfB']);
  calls.length = 0;
  const every = (await n8nScan(c, { text: 'gpt-5', active_only: false })).data as any;
  assert.deepEqual(calls, ['GET /api/v1/workflows?limit=250']);
  assert.deepEqual(every.hits.map((h: any) => [h.id, h.active, h.where]).at(-1), ['wfE', false, 'node name']);
  // Hundreds of hits: counted, at most SCAN_MAX_HITS listed, and the answer fits the chat.
  _setChatN8nFetch((async () => new Response(JSON.stringify({ data: [{ id: 'big', name: 'Big', active: true, nodes: Array.from({ length: 300 }, (_, i) => ({ name: `Node ${i}`, type: 'x', parameters: { prompt: `Use gpt-5 for step ${i} ${'pad '.repeat(10)}` } })) }] }))) as any);
  const big = (await n8nScan(c, { text: 'gpt-5' })).data as any;
  assert.equal(big.hits_total, 300); assert.equal(big.capped, true);
  assert.ok(big.hits.length <= SCAN_MAX_HITS && big.hits_listed === big.hits.length);
  assert.ok(JSON.stringify(big).length <= 18_000, 'fits under the chat cut (20,000)');
  assert.deepEqual(big.workflows, [{ workflow: 'Big', id: 'big', active: true, hits: 300 }]);
  await assert.rejects(n8nScan({ n8nApiKey: '', n8nBaseUrl: 'x' }, { text: 'gpt-5' }), /not connected/);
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
  for (const t of ['engine_job', 'engine_errors', 'engine_queue', 'engine_logs', 'engine_deploy', 'n8n_executions', 'n8n_workflows', 'n8n_scan', 'make_scenarios', 'make_executions', 'engine_sql', 'chat_search', 'airtable_lookup']) assert.ok(rileyAlex.includes(t), t);
  assert.ok(rileyAlex.includes('close_lookup'), 'every agent reads Close');
  const rileyJosh = await ask(josh, 'Riley');
  assert.ok(rileyJosh.includes('engine_job') && !rileyJosh.includes('engine_sql') && !rileyJosh.includes('chat_search'));
  const cole = await ask(alex, 'Cole');
  assert.ok(cole.includes('close_lookup') && cole.includes('engine_job'), 'every agent reads the engine');
  // Whoever gets the n8n tools gets n8n_scan and the Make tools (Alex 2026-12-11): every agent, owner or member.
  for (const [u, ag] of [[josh, 'Riley'], [alex, 'Cole'], [josh, 'Echo']] as const) {
    const t = await ask(u, ag);
    assert.ok(['n8n_workflows', 'n8n_scan', 'make_scenarios', 'make_executions'].every((n) => t.includes(n)), `${ag}: ${t.join()}`);
  }
  // A phone call reads too (read-only investigation), still with no write tools.
  await chatTurn({ db, cfg: cfg(), at, model, user: alex }, { agent: 'Riley', message: 'hi', phone: 'PHONE CALL' });
  const phone = seen.at(-1)!;
  assert.ok(['n8n_scan', 'make_scenarios', 'engine_errors'].every((n) => phone.includes(n)) && !phone.some((n) => WRITE_TOOL_NAMES.includes(n) || n === 'propose_change'), phone.join());
  const scribe = await ask(josh, 'Scribe');
  assert.ok(scribe.includes('engine_job') && scribe.includes('close_lookup') && !scribe.some((t) => /^engine_sql$|chat_search/.test(t)), `a member: no engine_sql, no chat_search: ${scribe.join()}`);
  // Cole's contract tools (2026-12-03) only make a Decision card; the contract is written on Alex's Approve.
  const { CONTRACT_TOOL_NAMES } = await import('../src/hq/contractActions.js');
  for (const t of CONTRACT_TOOL_NAMES) assert.ok(cole.includes(t), `Cole in Alex's chat has ${t}`);
  assert.ok(!rileyAlex.some((t) => CONTRACT_TOOL_NAMES.includes(t)), 'only Cole has the contract tools');
  assert.ok(![...rileyAlex, ...cole].filter((t) => !WRITE_TOOL_NAMES.includes(t) && !CONTRACT_TOOL_NAMES.includes(t)).some((t) => /send|update|create|write|delete/.test(t)), 'no write tools among the read tools (beyond the safe writes, 2026-11-30)');
});

test('chat: voice stays quick (4 look-ups) and hands a deeper check to a typed reply in the same chat (Alex 2026-12-11)', { skip }, async () => {
  await upsertUser(db, 'alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const id = Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id);
  const alex = { id, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const { VOICE_HANDOFF, FOLLOW_UP_ASK, INVESTIGATE_RULE } = await import('../src/hq/chat.js');
  const calls: { tools: string[]; last: string; stable: string }[] = [];
  let typed = 0;
  const model: ChatModel = async (stable, _v, m, tools) => {
    calls.push({ tools: tools.map((t) => t.name), last: JSON.stringify(m.at(-1)?.content ?? ''), stable: stable[0] });
    if (tools.length && (calls.length <= 4 || typed++ < 6)) return { content: [{ type: 'tool_use', id: `v${calls.length}`, name: 'engine_queue', input: {} }], stop_reason: 'tool_use' };
    return { content: [{ type: 'text', text: calls.length === 5 ? 'Found 2 so far. I\'m handing the full check to a typed reply in this chat.' : 'Full check: 9 workflows use gpt-5.' }], stop_reason: 'end_turn' };
  };
  const at = { list: async () => [] } as any;
  const r = await chatTurn({ db, cfg: cfg(), at, model, user: alex }, { agent: 'Riley', message: 'where do we use gpt 5?', voice: true });
  assert.equal(calls.length, 5, '4 quick look-ups, then the spoken answer');
  assert.ok(calls.slice(0, 4).every((c) => c.tools.length > 0) && calls[4].tools.length === 0);
  assert.ok(calls[4].last.includes(VOICE_HANDOFF.slice(0, 40)), 'told to say it hands the check to a typed reply');
  assert.ok(calls[0].stable.includes(INVESTIGATE_RULE), 'every agent gets the investigate rule');
  assert.match(r.reply.text, /typed reply/);
  assert.ok(r.handoff, 'a typed follow-up was started');
  await r.handoff;
  assert.ok(calls[5].last.includes(FOLLOW_UP_ASK.slice(0, 40)), 'the typed reply is asked to do the full check');
  assert.equal(calls.length, 5 + 6 + 1, 'the typed reply used more look-ups than voice allows, then answered');
  assert.ok(calls.slice(5, 11).every((c) => c.tools.includes('n8n_scan')));
  const msgs = (await db.query(`SELECT role, text FROM hq_chat_messages WHERE thread_id=$1 ORDER BY id`, [r.threadId])).rows;
  assert.deepEqual(msgs.map((x) => x.role), ['user', 'assistant', 'assistant'], 'one question, the spoken answer, the typed full check');
  assert.equal(msgs[2].text, 'Full check: 9 workflows use gpt-5.');
  // A quick voice answer hands nothing over.
  calls.length = 0; typed = 99;
  const q = await chatTurn({ db, cfg: cfg(), at, model: async () => ({ content: [{ type: 'text', text: 'Two campaigns.' }], stop_reason: 'end_turn' }), user: alex }, { agent: 'Riley', message: 'how many?', voice: true });
  assert.equal(q.handoff, null);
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
