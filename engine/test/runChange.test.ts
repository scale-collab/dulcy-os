// Full access with one approval gate (Alex 2026-12-02): "agents work like real employees with full access, and my approval
// is the only gate". Run Change cards (agents/runChange.ts), the all-history query (hq/chatQuery.ts), EmailBison reads
// (emailbison_get) and propose_change for every agent. Fake Airtable / schema snapshot only: no live calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { _resetLookupSchema } from '../src/hq/chatLookup.js';
import { aggregate, airtableQuery, whereFormula } from '../src/hq/chatQuery.js';
import { RUN_CHANGE_ACTION, bisonBody, SYSTEM_ISSUES_TABLE, changeCardFields, checkSteps, followsApproval, issueIdsFromSteps, runChangeStage, stepLine, type ReadyStep } from '../src/agents/runChange.js';
import { ISSUES, IF, approveIssuesFromCard } from '../src/agents/riley.js';
import { holdReason } from '../src/hq/autoApprove.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { STAGES } from '../src/stages/index.js';
import { scrubBison } from '../src/hq/chatBison.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

const deps = (at: any = { list: async () => [] }) => ({ at, knowledgeDir: REPO, workspace: async (w: string) => ({ teamId: Number(w) || 72, client: 'Twenty West Media' }), jobKinds: Object.keys(STAGES) });

test('checkSteps: names → IDs; secret, computed, unknown, purchases and workspace switching refused', async () => {
  _resetLookupSchema();
  const ok = await checkSteps([
    { system: 'airtable', op: 'update', table: 'campaigns', record_id: 'recAAAAAAAAAAAAAA', fields: { 'Campaign Status': 'Paused' } },
    { system: 'emailbison', workspace: '72', method: 'PATCH', path: '/api/campaigns/604/resume' },
    { system: 'engine', job: 'leadlist.verify', input: { x: 1 } },
  ], deps());
  assert.deepEqual(ok[0], { system: 'airtable', op: 'update', table: 'Campaigns', tableId: CAMPAIGNS, record_id: 'recAAAAAAAAAAAAAA', fields: { fldZABZwE9SmnwMv3: 'Paused' }, names: { fldZABZwE9SmnwMv3: 'Campaign Status' } });
  assert.deepEqual(ok[1], { system: 'emailbison', teamId: 72, client: 'Twenty West Media', method: 'PATCH', path: '/api/campaigns/604/resume' });
  assert.equal(stepLine(ok[0], 0), '1. Airtable: Update record recAAAAAAAAAAAAAA in Campaigns: Campaign Status = Paused');
  assert.equal(stepLine(ok[1], 1), '2. EmailBison (Twenty West Media): PATCH /api/campaigns/604/resume');
  const no = async (steps: unknown[], re: RegExp) => assert.rejects(checkSteps(steps, deps()), re);
  await no([{ system: 'airtable', op: 'update', table: 'clients', record_id: 'recAAAAAAAAAAAAAA', fields: { 'EmailBison API': 'x' } }], /secret field/);
  await no([{ system: 'airtable', op: 'update', table: 'campaigns', record_id: 'recAAAAAAAAAAAAAA', fields: { 'Bounced %': 1 } }], /computed/);
  await no([{ system: 'airtable', op: 'delete', table: 'campaigns' }], /record_id/);
  await no([{ system: 'airtable', op: 'create', table: 'no such table', fields: { a: 1 } }], /unknown table/);
  await no([{ system: 'engine', job: 'account.approve_purchase' }], /own card/);
  await no([{ system: 'engine', job: 'not.a.job' }], /unknown engine job/);
  await no([{ system: 'emailbison', workspace: 72, method: 'POST', path: '/api/workspaces/v1.1/switch-workspace' }], /never changed/);
  await no([{ system: 'emailbison', workspace: 72, method: 'GET', path: '/api/campaigns' }], /POST, PUT, PATCH or DELETE/);
  await no([], /at least one/);
});

test('the card: every step in plain words, Action Run Change; a delete or money step always waits for Alex', () => {
  const steps: ReadyStep[] = [{ system: 'airtable', op: 'delete', table: 'Sales Data', tableId: 'tblmEyHVAXDRwPxN9', record_id: 'rec4w8dVDhuS20pFY' }];
  const f = changeCardFields({ agent: 'Cole', title: 'Delete the Test Prospect row', why: 'A test row', steps, follows: 'recbcA2h1hY5txhMy' });
  assert.equal(f[DF.action], RUN_CHANGE_ACTION);
  assert.match(String(f[DF.fix]), /1\. Airtable: DELETE record rec4w8dVDhuS20pFY from Sales Data/);
  assert.deepEqual(JSON.parse(String(f[DF.actionInput])).follows, 'recbcA2h1hY5txhMy');
  assert.match(holdReason({ action: RUN_CHANGE_ACTION, pile: 'Fixes' as any, title: String(f[DF.title]), fix: String(f[DF.fix]), isReply: false })!, /deletes/);
  const resume = changeCardFields({ agent: 'Atlas', title: 'MJJ 604: verify and resume', why: 'w', steps: [{ system: 'emailbison', teamId: 3, client: 'MJJ', method: 'PATCH', path: '/api/campaigns/604/resume' }] });
  assert.equal(holdReason({ action: RUN_CHANGE_ACTION, pile: 'Fixes' as any, title: String(resume[DF.title]), fix: String(resume[DF.fix]), isReply: false }), null, 'a resume may be auto-approved');
});

test('follows: a Run Change carrying out a card Alex already approved with nothing to run needs no second tap', () => {
  const now = Date.parse('2026-12-02T20:00:00Z');
  const prior = { id: 'recEMx3dtqSnSv4Db', agent: 'Atlas', status: 'Done', result: 'Approved (no automatic action)', decidedAt: '2026-12-01T22:35:59Z', decidedBy: 'Alex' };
  const card = { agent: 'Atlas', actionInput: JSON.stringify({ steps: [], follows: 'recEMx3dtqSnSv4Db' }), holdReason: null };
  assert.equal(followsApproval(card, prior, now), 'Alex (approved card recEMx3dtqSnSv4Db)');
  assert.equal(followsApproval({ ...card, holdReason: 'it deletes something' }, prior, now), null, 'deletes still wait');
  assert.equal(followsApproval({ ...card, agent: 'Riley' }, prior, now), null, 'another agent');
  assert.equal(followsApproval(card, { ...prior, result: 'Done: applied' }, now), null, 'a card that ran its own action');
  assert.equal(followsApproval(card, { ...prior, status: 'Rejected' }, now), null);
  assert.equal(followsApproval(card, prior, now + 8 * 86_400_000), null, 'older than 7 days');
});

test('runChangeStage: a dry run says what it would do; engine steps start the job', { skip }, async () => {
  const cfg = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url! } as NodeJS.ProcessEnv);
  const ctx = (dry: boolean, steps: ReadyStep[], id = 900001): any => ({
    db, cfg: { ...cfg, dryRun: dry, liveStages: dry ? [] : ['agent.run_change'] }, job: { id, record_id: 'recDEC0000000000A', input: { steps }, kind: 'agent.run_change', dry_run: dry },
    get dryRun() { return dry; }, step: async (_k: string, fn: () => Promise<unknown>) => fn(),
  });
  const r1 = await runChangeStage(ctx(true, [{ system: 'engine', job: 'leadlist.verify', input: {} }]));
  assert.match(String(r1.message), /^Would run 1 step\(s\) \(dry run/);
  const r2 = await runChangeStage(ctx(false, [{ system: 'engine', job: 'leadlist.verify', input: { a: 1 }, record_id: 'recLIST0000000001' }], 900002));
  assert.match(String(r2.message), /^Done, 1 step:\n✓ 1\. Engine: run leadlist\.verify on recLIST0000000001/);
  const j = (await db.query(`SELECT kind, record_id FROM jobs WHERE request_id='run-change:900002:0'`)).rows[0];
  assert.deepEqual(j, { kind: 'leadlist.verify', record_id: 'recLIST0000000001' });
  await db.query(`DELETE FROM jobs WHERE request_id LIKE 'run-change:9000%'`);
});

test('airtable_query: every row, grouped and summed; regex, dates and days_ago conditions', async () => {
  _resetLookupSchema();
  const f = { id: 'fldX', name: 'Email 1', type: 'multilineText' } as any;
  assert.equal(whereFormula(f, { field: 'Email 1', op: 'matches', value: '\\{[A-Z_]+\\}' }), "REGEX_MATCH({Email 1}&'','\\\\{[A-Z_]+\\\\}')");
  assert.equal(whereFormula({ id: 'fldD', name: 'Created', type: 'createdTime' } as any, { field: 'Created', op: 'after', days_ago: 60 }), "IS_AFTER({Created},DATEADD(TODAY(),-60,'days'))");
  assert.throws(() => whereFormula(f, { field: 'Email 1', op: 'after', value: '2026-01-01' }), /not a date field/);
  assert.throws(() => whereFormula(f, { field: 'Email 1', op: 'matches', value: '(' }), /not a valid regular expression/);
  const rows = [
    { id: 'r1', createdTime: '', fields: { s: 'Active', n: 10 } }, { id: 'r2', createdTime: '', fields: { s: 'Active', n: 5 } }, { id: 'r3', createdTime: '', fields: { s: 'Paused', n: 1 } },
  ];
  const agg = aggregate(rows as any, [{ id: 's', name: 'Status', type: 'singleSelect' } as any], [{ id: 'n', name: 'Sent', type: 'number' } as any], []);
  assert.deepEqual(agg.total, { count: 3, sum: { Sent: 16 } });
  assert.deepEqual(agg.groups, [{ group: { Status: 'Active' }, count: 2, sum: { Sent: 15 } }, { group: { Status: 'Paused' }, count: 1, sum: { Sent: 1 } }]);
  // Through the tool: the formula reaches Airtable, every page is asked for (not 50 rows).
  const calls: { formula: string; max: number }[] = [];
  const at = { list: async (_t: string, formula: string, _f: string[], max: number) => { calls.push({ formula, max }); return rows.map((r) => ({ ...r, fields: { fldZABZwE9SmnwMv3: r.fields.s } })); } };
  const r = await airtableQuery(at as any, REPO, { owner: true }, { table: 'campaigns', where: [{ field: 'Campaign Status', op: 'not_empty' }], group_by: ['Campaign Status'] });
  assert.equal(r.data.total.count, 3);
  assert.equal(calls[0].max, 100_001, 'all history: up to 100,000 rows');
  assert.match(calls[0].formula, /\{Campaign Status\}&''!=''/);
  await assert.rejects(airtableQuery(at as any, REPO, { owner: true }, { table: 'clients', group_by: ['EmailBison API'] }), /secret field/);
});

test('emailbison answers lose secret-looking keys', () => {
  assert.deepEqual(scrubBison({ id: 1, api_token: 'x', sender: { smtp_password: 'p', email: 'a@b.c' }, list: [{ imap_host: 'h', name: 'n' }] }), { id: 1, sender: { email: 'a@b.c' }, list: [{ name: 'n' }] });
});

test('every agent gets the full-access tools; propose_change makes ONE Run Change card and runs nothing', { skip }, async () => {
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url!, KNOWLEDGE_DIR: REPO } as NodeJS.ProcessEnv), knowledgeDir: REPO };
  await upsertUser(db, 'owner@example.test', 'owner', 'owner long password 1', 'Alex');
  const ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email='owner@example.test'`)).rows[0].id);
  const created: Record<string, unknown>[] = [];
  const at = { list: async () => [], get: async () => null, create: async (_t: string, f: Record<string, unknown>) => { created.push(f); return 'recRUNCHANGE00001'; }, update: async () => undefined };
  for (const agent of ['Scout', 'Echo', 'Cole', 'Scribe'] as const) {
    let tools: string[] = [];
    const model: ChatModel = async (_s, _v, _m, t) => { tools = t.map((x: any) => x.name); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
    await chatTurn({ db, cfg, at: at as any, model, user: { id: ownerId, email: 'owner@example.test', name: 'Alex', role: 'owner' } as any }, { agent, message: 'hi' });
    for (const t of ['airtable_query', 'airtable_lookup', 'emailbison_get', 'propose_change', 'ask_agent', 'engine_jobs', 'close_lookup', 'fathom_meetings', 'slack_read']) assert.ok(tools.includes(t), `${agent} has ${t}`);
  }
  let n = 0;
  const model: ChatModel = async () => (n++ === 0
    ? { content: [{ type: 'tool_use', id: 'p1', name: 'propose_change', input: { title: 'Pause campaign 604 in Airtable', why: 'Bounce is 6%', steps: [{ system: 'airtable', op: 'update', table: 'campaigns', record_id: 'recAAAAAAAAAAAAAA', fields: { 'Campaign Status': 'Paused' } }] } }], stop_reason: 'tool_use' }
    : { content: [{ type: 'text', text: 'Card made; it runs on your ✅.' }], stop_reason: 'end_turn' });
  const r = await chatTurn({ db, cfg, at: at as any, model, user: { id: ownerId, email: 'owner@example.test', name: 'Alex', role: 'owner' } as any }, { agent: 'Scout', message: 'pause 604' });
  assert.equal(created.length, 1);
  assert.equal(created[0][DF.action], 'Run Change');
  assert.equal(created[0][DF.agent], 'Scout');
  assert.equal(created[0][DF.status], 'New');
  assert.equal(r.reply.tools[0].name, 'propose_change');
  void DECISIONS;
});

// 2026-12-02 (Alex): agents post in The Marketing Cartel's Google Chat ("Dulcy Outbound") like a client Slack channel,
// as Alex, only from an approved Run Change card. Fake Google endpoints only.
test('Google Chat: a googlechat step reads the space by client name and posts as Alex on the card', { skip }, async () => {
  const { sealSecret } = await import('../src/instant/secrets.js');
  const { _setGmailFetch } = await import('../src/hq/gmail.js');
  const { _setGoogleChatFetch, googleChatRead } = await import('../src/hq/googleChat.js');
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url!, HQ_GOOGLE_CLIENT_ID: 'cid', HQ_GOOGLE_CLIENT_SECRET: 'csecret' } as NodeJS.ProcessEnv), liveStages: ['agent.run_change'], dryRun: false };
  await db.query(`DELETE FROM hq_gmail`);
  await db.query(`INSERT INTO hq_gmail (id, email, sealed_token, scopes, connected_by) VALUES (1,'alex@example.test',$1,'x','Alex')`, [sealSecret(cfg.engineSecret, 'gmail', 'refresh-xyz')]);
  _setGmailFetch((async () => new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })) as any);
  const posts: any[] = [];
  _setGoogleChatFetch((async (u: string, init: any) => {
    if (u.includes('/spaces?')) return new Response(JSON.stringify({ spaces: [{ name: 'spaces/AAA', displayName: 'Dulcy Outbound' }, { name: 'spaces/BBB', displayName: 'Family' }] }), { status: 200 });
    if (init?.method === 'POST') { posts.push({ u, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ name: 'spaces/AAA/messages/m1' }), { status: 200 }); }
    return new Response(JSON.stringify({ messages: [{ createTime: '2026-12-02T15:00:00Z', sender: { displayName: 'Dan' }, text: 'When does the new campaign start?' }] }), { status: 200 });
  }) as any);
  const r = await googleChatRead(db, cfg as any, { client: 'The Marketing Cartel', days: 30 });
  assert.equal(r.data.space, 'Dulcy Outbound');
  assert.equal(r.data.messages[0].text, 'When does the new campaign start?');
  const steps = await checkSteps([{ system: 'googlechat', space: 'Marketing Cartel', text: 'Starts Monday.' }], deps());
  assert.equal(stepLine(steps[0], 0), '1. Google Chat (Marketing Cartel), as Alex: "Starts Monday."');
  const ctx: any = { db, cfg, job: { id: 900010, record_id: 'recDEC0000000000B', input: { steps }, kind: 'agent.run_change', dry_run: false }, dryRun: false, step: async (_k: string, fn: () => Promise<unknown>) => fn() };
  const done = await runChangeStage(ctx);
  assert.match(String(done.message), /Done, 1 step/);
  assert.deepEqual(posts, [{ u: 'https://chat.googleapis.com/v1/spaces/AAA/messages', body: { text: 'Starts Monday.' } }]);
  _setGmailFetch(undefined); _setGoogleChatFetch(undefined);
  await db.query(`DELETE FROM hq_gmail`);
});

test('a ✅ card that makes a System Issue approves it and starts Riley (CI (8), Alex 2026-12-04)', async () => {
  assert.equal(SYSTEM_ISSUES_TABLE, ISSUES);
  const steps: ReadyStep[] = [
    { system: 'airtable', op: 'create', table: 'System Issues', tableId: ISSUES, fields: {}, names: {} },
    { system: 'airtable', op: 'update', table: 'Domains', tableId: 'tblJHdcoT1x3vh3DN', record_id: 'recDOM0000000000A', fields: {}, names: {} },
    { system: 'airtable', op: 'update', table: 'System Issues', tableId: ISSUES, record_id: 'recISSUE00000000B', fields: {}, names: {} },
    { system: 'engine', job: 'leadlist.verify', input: {} },
  ];
  assert.deepEqual(issueIdsFromSteps(steps, ['recISSUE00000000A', 'recDOM0000000000A', 'recISSUE00000000B', undefined]), ['recISSUE00000000A', 'recISSUE00000000B']);
  // New and Waiting for Alex are approved (Code PR → Approved); an issue already Fixed is left alone.
  const rows: Record<string, Record<string, unknown>> = {
    recISSUE00000000A: { [IF.title]: 'CI (8) cleanup', [IF.status]: 'New', [IF.fixType]: 'Code PR' },
    recISSUE00000000B: { [IF.title]: 'Other', [IF.status]: 'Waiting for Alex', [IF.fixType]: 'Code PR' },
    recISSUE00000000C: { [IF.title]: 'Old', [IF.status]: 'Fixed', [IF.fixType]: 'Code PR' },
  };
  const updates: [string, Record<string, unknown>][] = [];
  const at = { get: async (_t: string, id: string) => (rows[id] ? { id, createdTime: '', fields: rows[id] } : null), update: async (_t: string, id: string, f: Record<string, unknown>) => { updates.push([id, f]); } };
  const ctx: any = { cfg: {}, db: null, dryRun: false, job: { record_id: 'recDEC0000000000A' }, step: async (_k: string, fn: () => Promise<unknown>) => fn() };
  const done = await approveIssuesFromCard(ctx, ['recISSUE00000000A', 'recISSUE00000000B', 'recISSUE00000000C'], at as any);
  assert.equal(done.length, 2);
  assert.deepEqual(updates, [['recISSUE00000000A', { [IF.status]: 'Approved' }], ['recISSUE00000000B', { [IF.status]: 'Approved' }]]);
});

test('an EmailBison body kept as JSON text is sent as the object (MJJ warmup 422, 2026-12-07)', () => {
  assert.deepEqual(bisonBody('{"sender_email_ids":[6942,6943],"daily_limit":30}'), { sender_email_ids: [6942, 6943], daily_limit: 30 });
  assert.deepEqual(bisonBody({ a: 1 }), { a: 1 });
  assert.equal(bisonBody('plain text'), 'plain text');
  assert.equal(bisonBody('{not json'), '{not json');
  assert.equal(bisonBody(undefined), undefined);
});
