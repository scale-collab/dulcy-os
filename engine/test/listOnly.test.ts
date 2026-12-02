// List only from chat (Alex, 2026-12-02): "build the list only one, emails only". start_list in Ada's / Atlas's owner chat
// makes a "Start List Only" Decision card (it starts nothing); only Alex's own ✅ starts it (never auto-approve, never a
// member); the stage makes the list-only plan; the pipeline runs filters → TAM → sample → the capped pull → all contacts →
// MillionVerifier and stops at list_ready with ONE message from Ada. No approval cards, no copy, no campaign; phone numbers only when the card asks (mobile / business / both, right after Verify, no second card).
// Fake Airtable and Claude over HTTP: nothing real is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { ACTIVE, CP, LIST_ONLY_DEFAULT, LIST_ONLY_MAX, LIST_READY, listCap, listReadyText, type PlanT } from '../src/agents/campaignPlan.js';
import { IN_PROGRESS, plansInProgress } from '../src/campaign/siblings.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { F, LEAD_LISTS } from '../src/airtable/bridge.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { START_LIST_ACTION, runStartList } from '../src/hq/chatPlan.js';
import { upsertUser } from '../src/hq/auth.js';
import { decide } from '../src/hq/decisions.js';
import { listPlans, pressPlanAction } from '../src/hq/centerActions.js';
import { holdReason, HOLD_ACTIONS } from '../src/hq/autoApprove.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { STAGES } from '../src/stages/index.js';
import { planStep, planTaskView } from '../src/hq/generators.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const WS = 'tblcjRBGJEWh5KgOt';
const DULCY = 'recJx0WwHsdsvcVIN', ACME = 'recW0000000000001';
const LL_WHICH_CAMPAIGN = 'fldepbn71awSjmZPV';

// ---------- pure ----------
test('list only (pure): the cap (default 100, 1 to 1,000); list_ready is an end, not an in-progress state; the ready message', () => {
  assert.equal(listCap(undefined), LIST_ONLY_DEFAULT); assert.equal(listCap(''), 100); assert.equal(listCap(250), 250); assert.equal(listCap('1,000'), 1000);
  assert.equal(listCap(1001), null); assert.equal(listCap(0), null); assert.equal(listCap('lots'), null); assert.equal(LIST_ONLY_MAX, 1000);
  assert.ok(!ACTIVE.includes(LIST_READY)); assert.deepEqual([...IN_PROGRESS].sort(), [...ACTIVE].sort());
  const t = listReadyText({ name: 'XLR8 prospect: US plumbers', client: 'Dulcy', cap: 100, fields: { [F.companyGood]: 96, [F.contactGood]: 120, [F.leads]: 81, [F.verifyGood]: 75, [F.verifyRisky]: 6, [F.verifyBad]: 20, [F.sheetLink]: 'https://docs.google.com/spreadsheets/d/x' } });
  assert.equal(t, ['**List ready: XLR8 prospect: US plumbers** (Dulcy, list only).', 'Companies found: 96 usable (cap 100).', 'Contacts: 120.', 'Verified emails: 81 (MillionVerifier: 75 good, 6 risky, 20 bad).', 'Sheet: https://docs.google.com/spreadsheets/d/x', 'Emails only: no campaign was made and nothing was sent.'].join('\n'));
  // Its own short steps (no approvals, no copy) and an Atlas task that never waits on Alex.
  assert.deepEqual(planStep('verify', true), { step: 7, total: 9, label: 'Verifying emails' });
  assert.deepEqual(planStep('phones', true), { step: 8, total: 9, label: 'Phone numbers' }, 'mobile / business numbers: one step');
  assert.equal(planStep('approval1', true), undefined);
  const v = planTaskView({ id: 4, client: 'Dulcy', state: 'list_ready', copy_state: null, plan_error: null, campaign_name: 'x', created_at: '', updated_at: '', list_only: true, list_cap: 100 });
  assert.equal(v.status, 'done'); assert.equal(v.progress?.label, 'List ready');
  // Auto-approve never approves it; the stage exists and is the card's action.
  assert.ok(HOLD_ACTIONS[START_LIST_ACTION]);
  assert.match(String(holdReason({ action: START_LIST_ACTION, pile: 'Orchestrator' as any, title: 'Start list only: x', fix: 'On ✅: Scout pulls', isReply: false })), /starts work an agent asked for in chat/);
  assert.ok(STAGES['campaign.list_only_start']);
});

// ---------- Fake world ----------
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let patches: { table: string; id: string; fields: Record<string, unknown> }[] = [];
const ASK_EMPTY = { requirements: [], offer: '', goal_why: '', inboxes_for_campaign: 0, inboxes_why: '', learned: [], move_why: '', thesis_why: '', who_plain: '', opportunity: '', offer_why: '', success: '', tests: [], comparables: [], thin: '', timing: '', take: '' };
const askShape = (x: any) => (x && typeof x === 'object' && 'move' in x && 'campaign_name' in x ? { ...ASK_EMPTY, ...x } : x);
let claudeAnswers: unknown[] = []; let claudeCalls: any[] = [];
let db: Db, server: http.Server, base = '';
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname.startsWith('/c/')) {
        claudeCalls.push(JSON.parse(raw));
        return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: JSON.stringify(askShape(claudeAnswers.shift() ?? {})) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      const parts = u.pathname.split('/'); const table = parts[4]; const rows = (tables[table] ??= {});
      if (req.method === 'GET') {
        if (parts[5]) { const r = rows[parts[5]]; res.statusCode = r ? 200 : 404; return res.end(JSON.stringify(r ? { id: parts[5], fields: r, createdTime: '2026-12-01T00:00:00.000Z' } : { error: 'NOT_FOUND' })); }
        const f = u.searchParams.get('filterByFormula') ?? '';
        const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
        const status = /^\{Status\}='(\w+)'$/.exec(f)?.[1];
        const list = Object.entries(rows).filter(([rid, r]) => (!ids.length || ids.includes(rid)) && (!status || table !== DECISIONS || r[DF.status] === status));
        return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields, createdTime: '2026-12-01T00:00:00.000Z' })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
        if (req.method === 'PATCH') { patches.push({ table, id: r.id, fields: r.fields }); Object.assign((rows[r.id] ??= {}), r.fields); return r; }
        const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
      }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {
    [WS]: { [DULCY]: { Name: 'Dulcy', fld48x6Yg3v6RP30W: 'Dulcy', ID: 1, Status: 'Active', 'Client Type': 'Paying Client' }, [ACME]: { Name: 'Acme', ID: 7, Status: 'Active', 'Client Type': 'Paying Client' } },
    // Both clients already sent (not "new"), none past 60%: the pipeline's own triggers start nothing here.
    [CAMPAIGNS]: {
      recC0000000000001: { [CP.name]: 'Dulcy v1', [CP.client]: [DULCY], [CP.sent]: 1000, [CP.interested]: 5, [CP.progress]: 10, [CP.status]: 'Active' },
      recC0000000000002: { [CP.name]: 'Acme v1', [CP.client]: [ACME], [CP.sent]: 1000, [CP.interested]: 5, [CP.progress]: 10, [CP.status]: 'Active' },
    },
  };
  patches = []; claudeAnswers = []; claudeCalls = []; _resetCampaignsCache();
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, campaign_plans, lead_companies, hq_auto_launch, hq_settings_log, hq_users, hq_chat_threads, hq_chat_messages, hq_card_links, hq_card_agreed, hq_agent_tasks, hq_agent_handoffs, list_actuals, hq_card_revisions RESTART IDENTITY CASCADE');
});
function cfg(over: Partial<Config> = {}, stages: string[] = ['campaign.pipeline']): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: stages, knowledgeDir: REPO, atlasCampaignsOn: true, rileyOn: false, slackDecisionsOn: false, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, ...over };
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
let n = 0;
async function run(c: Config, kind: string, input: Record<string, unknown> = {}, recordId = `${kind}-${++n}`) {
  const q = await enqueue(db, { kind, recordId, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
/** What the Lead List bridge does after it runs a button: clear the action, write the job and its status. */
async function bridgeDone(listRec: string, kind: string, extra: Record<string, unknown> = {}) {
  const q = await enqueue(db, { kind, recordId: `fake-${kind}-${++n}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded' WHERE id=$1`, [q.job.id]);
  Object.assign(tables[LEAD_LISTS][listRec], { [F.engineAction]: null, [F.engineStatus]: 'Done', [F.engineJobId]: String(q.job.id), ...extra });
}
const cards = () => Object.entries(tables[DECISIONS] ?? {});

// ---------- start_list: a card, never a start ----------
test('start_list: Ada / Atlas in Alex\'s chat make ONE "Start List Only" card (sized in verified leads, companies back-engineered) and start nothing; members, other agents and asked agents are refused', { skip }, async () => {
  const c = cfg();
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const thread = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES (1,'Atlas','user','x') RETURNING id`)).rows[0].id);
  const x = { db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Atlas', threadId: thread };
  const out = await runStartList(x, { name: '[XLR8] US Plumbers, $600k-$3M Rev', brief: 'Plumbing companies, US home services, $600k-$3M revenue, owner or decision maker, for prospect David Crews at XLR8', leads: 100 });
  const [rec, card] = cards()[0];
  assert.equal(out.card, rec);
  assert.equal(card[DF.action], START_LIST_ACTION); assert.equal(card[DF.status], 'New'); assert.equal(card[DF.agent], 'Atlas'); assert.equal(card[DF.client], 'Dulcy', 'a prospect goes under Dulcy');
  assert.equal(card[DF.title], 'Start list only: [XLR8] US Plumbers, $600k-$3M Rev - DiscoLike');
  // Alex 2026-12-02: 100 = verified leads; no history → 0.22 per company → ceil(100 ÷ 0.22 × 1.2) = 546 companies.
  assert.equal(card[DF.fix], 'On ✅: Scout pulls up to 546 companies → owner / decision maker → MillionVerifier (goal: 100 verified leads). Emails only, no campaign, nothing sent.');
  const goal = 'Goal: 100 verified leads ≈ 546 companies (based on the default 0.22 verified leads per company: 100 companies ≈ 20-25 verified; no list history yet for Dulcy or this audience).';
  assert.equal(card[DF.checked], `Client: Dulcy.\n${goal}\nAsked by Alex in Atlas's chat.`);
  const input = JSON.parse(String(card[DF.actionInput]));
  assert.deepEqual({ ...input, client: undefined }, { client: undefined, clientName: 'Dulcy', name: '[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike', brief: 'Plumbing companies, US home services, $600k-$3M revenue, owner or decision maker, for prospect David Crews at XLR8', leads: 100, companies: 546, goal, phones: 'none', threadId: thread });
  assert.equal((out.data as any).started, false);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans`)).rows[0].n, 0, 'the tool starts nothing');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs`)).rows[0].n, 0, 'and queues nothing');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_card_links WHERE decision_rec=$1 AND thread_id=$2`, [rec, thread])).rows[0].n, 1, 'the chat is linked to its card');
  // Refusals: nothing is asked.
  await assert.rejects(runStartList({ ...x, owner: false }, { name: '[X] x list', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartList({ ...x, agent: 'Riley' }, { name: '[X] x list', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartList({ ...x, asked: true }, { name: '[X] x list', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartList(x, { name: '[X] x list', brief: 'x y z', leads: 0 }), /final verified leads wanted \(1 to 100,000\): no card was made/);
  await assert.rejects(runStartList({ ...x, cfg: { ...c, atlasCampaignsOn: false } }, { name: '[X] x list', brief: 'x y z' }), /ATLAS_CAMPAIGNS=on/);
  assert.equal(cards().length, 1, 'still the one card');
  // A named client; the default cap.
  const acme = await runStartList({ ...x, agent: 'Ada' }, { client: 'acme', name: '[Acme] US Roofers', brief: 'US roofers 11-50' });
  assert.match(acme.note, /\(Acme, 100 verified leads ≈ 546 companies\)$/);
  assert.equal(JSON.parse(String(tables[DECISIONS][acme.card!][DF.actionInput])).companies, 546);
  // A goal past one pull's 1,000 companies: capped, said plainly (never above the max).
  const big = await runStartList({ ...x, agent: 'Ada' }, { client: 'acme', name: '[Acme] US Roofers big', brief: 'US roofers 11-50', leads: 500 });
  const bi = JSON.parse(String(tables[DECISIONS][big.card!][DF.actionInput]));
  assert.deepEqual([bi.leads, bi.companies], [500, 1000]);
  assert.match(String(tables[DECISIONS][big.card!][DF.checked]), /Goal: 500 verified leads ≈ 2,728 companies, capped at 1,000 companies \(the most one list-only pull takes\) ≈ 183 verified leads expected/);
  assert.match(String(tables[DECISIONS][big.card!][DF.fix]), /up to 1,000 companies .*\(goal: 183 verified leads\)/);
});

test('start_list in chat: offered to Ada / Atlas in the owner\'s own chat only; the card rides on the tool call (shown inline)', { skip }, async () => {
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
  const alex = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const josh = { id: 2, email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };
  const seen: { tools: string[]; stable: string[] }[] = []; let script: any[] = [];
  const model: ChatModel = async (stable, _v, _m, tools) => { seen.push({ tools: tools.map((t) => t.name), stable }); return script.shift() ?? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  const c = cfg();
  script = [{ content: [{ type: 'tool_use', id: 't1', name: 'start_list', input: { client: 'Dulcy', name: '[XLR8] US Plumbers', brief: 'US plumbers, owners', leads: 100 } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Card below: up to 100 plumbers, emails only, no campaign, nothing sent. Tap Approve to start; Ada messages you when it is ready.' }], stop_reason: 'end_turn' }];
  const r = await chatTurn({ db, cfg: c, at: at() as any, model, user: alex }, { agent: 'Ada', message: 'Pull 100 plumbing companies for David Crews at XLR8, list only, no campaign' });
  assert.ok(seen[0].tools.includes('start_list') && seen[0].tools.includes('start_plan'));
  assert.match(seen[0].stable[0], /start_list starts NOTHING: it shows a Decision card under your answer/);
  const t = r.reply.tools.find((x) => x.name === 'start_list')!;
  assert.match(String(t.card), /^rec/); assert.equal(t.card, cards()[0][0]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans`)).rows[0].n, 0);
  seen.length = 0;
  await chatTurn({ db, cfg: c, at: at() as any, model, user: josh }, { agent: 'Atlas', message: 'pull a list' });
  assert.ok(!seen[0].tools.includes('start_list'), 'a member\'s chat has no start_list');
  seen.length = 0;
  await chatTurn({ db, cfg: c, at: at() as any, model, user: alex }, { agent: 'Riley', message: 'pull a list' });
  assert.ok(!seen[0].tools.includes('start_list'), 'Riley has no start_list');
});

// ---------- only Alex approves; ✅ queues the stage ----------
test('the card: a member cannot approve it; Alex\'s ✅ queues campaign.list_only_start with the card\'s input', { skip }, async () => {
  const x = { db, cfg: cfg(), at: at() as any, owner: true, asked: false, agent: 'Ada', threadId: 3 };
  const out = await runStartList(x, { name: '[XLR8] US Plumbers', brief: 'US plumbers, owners', leads: 50 });
  const member = await decide(at() as any, out.card!, 'approve', 'Josh', { canSeeMoney: false });
  assert.equal(member.status, 403); assert.equal(member.error, 'only Alex starts a list from chat');
  const ok = await decide(at() as any, out.card!, 'approve', 'Alex', { canSeeMoney: true });
  assert.equal(ok.status, 200);
  const slack = { post: async () => ({ channel: 'C', ts: '1' }), reactions: async () => [], react: async () => undefined } as any;
  const tick = await decisionsTick(db, cfg({}, ['campaign.list_only_start']), at() as any, slack);
  assert.equal(tick.started, 1);
  const job = (await db.query(`SELECT kind, record_id, input, request_id, dry_run FROM jobs`)).rows[0];
  assert.equal(job.kind, 'campaign.list_only_start'); assert.equal(job.record_id, out.card); assert.equal(job.request_id, `decision:${out.card}`); assert.equal(job.dry_run, false);
  assert.equal(job.input.leads, 50); assert.equal(job.input.companies, 273, '50 ÷ 0.22 × 1.2 → 273'); assert.equal(job.input.name, '[XLR8] US Plumbers - DiscoLike');
});

// ---------- the stage, then the whole list ----------
test('list only end to end: ✅ → plan (list_only, cap) → Atlas plans the audience (no Campaign record) → filters → TAM → sample → capped pull → all contacts → verify → list_ready with ONE Ada message; no cards, no copy, no phones', { skip }, async () => {
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const out = await runStartList({ db, cfg: cfg(), at: at() as any, owner: true, asked: false, agent: 'Ada', threadId: 3 }, { name: '[XLR8] US Plumbers', brief: 'Plumbing companies, US home services, $600k-$3M revenue, owner or decision maker', companies: 250 });
  const card = out.card!;
  // An OLD card (before 2026-12-02: companies only, no leads / goal) still runs exactly as before.
  const { leads: _l, goal: _g, ...input } = { ...JSON.parse(String(tables[DECISIONS][card][DF.actionInput])), companies: 250 };
  tables[DECISIONS][card][DF.actionInput] = JSON.stringify(input);
  const stages = ['campaign.list_only_start', 'atlas.plan', 'campaign.pipeline'];
  const c = cfg({}, stages);
  // Atlas's answer for the list plan (the worker may run his job while the stage test runs).
  claudeAnswers = [{ move: 'first_campaign', why_move: '', campaign_name: 'whatever Claude says', icp: 'US residential plumbing companies, $600k-$3M revenue', targeting: 'US plumbing contractors serving homes, 5-30 employees; exclude franchises', persona: 'Owner, President, General Manager', pain: '', dream_outcome: '', proof: 'NONE FOUND', structure: 'Question → Proof → CTA', angles: [], objections_to_preempt: [], lead_goal: 5000, questions_for_alex: [] } satisfies Partial<PlanT>];

  // 1. The stage makes the plan (one per card, even when it runs twice) and queues Atlas.
  const s1 = await run(c, 'campaign.list_only_start', input, card);
  assert.equal(s1.job.status, 'succeeded', s1.job.error ?? '');
  assert.match(String(s1.job.result.message), /^List only started: "\[XLR8\] US Plumbers - DiscoLike" for Dulcy \(plan #1\), up to 250 companies\. Emails only, no campaign, nothing sent\. Ada messages when it is ready\./);
  const again = await run(c, 'campaign.list_only_start', input, card);
  assert.match(String(again.job.result.message), /already started \(plan #1\)/);
  const p0 = (await db.query(`SELECT * FROM campaign_plans`)).rows;
  assert.equal(p0.length, 1);
  assert.deepEqual([p0[0].ws_rec, p0[0].list_only, p0[0].list_cap, p0[0].list_name, p0[0].brief, p0[0].trigger_key], [DULCY, true, 250, '[XLR8] US Plumbers - DiscoLike', input.brief, `list:${card}`]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='atlas.plan'`)).rows[0].n, 1, 'Atlas starts at once');
  assert.deepEqual(await plansInProgress(db, [DULCY]), [], 'a list-only plan never counts toward the client\'s campaign cap');

  // 2. Atlas plans the audience: a Lead List with no campaign, direct emails only, sample + pull capped. No Campaign record.
  const campaignsBefore = 2;
  for (let i = 0; i < 3; i++) await runOnce(db, c);
  const a = (await db.query(`SELECT status, error, result FROM jobs WHERE kind='atlas.plan'`)).rows[0];
  assert.equal(a.status, 'succeeded', a.error ?? '');
  assert.match(claudeCalls[0].system.map((b: any) => b.text).join('\n'), /LIST ONLY \(Alex, 2026-12-02\): this is a lead list, NOT a campaign/);
  assert.equal(Object.keys(tables[CAMPAIGNS]).length, campaignsBefore, 'no Campaign record');
  const [listRec, list] = Object.entries(tables[LEAD_LISTS])[0];
  assert.equal(list[F.name], '[XLR8] US Plumbers - DiscoLike'); assert.deepEqual(list[F.client], [DULCY]); assert.equal(list[LL_WHICH_CAMPAIGN], undefined, 'no linked campaign: HQ shows it as List only');
  assert.equal(list[F.sampleSize], 100); assert.equal(list[F.expansionTarget], 250); assert.equal(list[F.includeDirect], true); assert.equal(list[F.includeGeneric], false);
  assert.equal(list[F.useLeadMagic], undefined); assert.equal(list[F.engineAction], 'Generate Filters');
  const p1 = (await db.query(`SELECT state, campaign_rec, plan FROM campaign_plans WHERE id=1`)).rows[0];
  assert.equal(p1.state, 'filters'); assert.equal(p1.campaign_rec, null); assert.equal(p1.plan.campaign_name, '[XLR8] US Plumbers - DiscoLike'); assert.equal(p1.plan.lead_goal, 0);
  const st = async () => (await db.query(`SELECT state, copy_state, decision_rec, decision2_rec FROM campaign_plans WHERE id=1`)).rows[0];

  // 3. Filters → TAM → sample (the same steps as a campaign plan).
  await bridgeDone(listRec, 'leadlist.filters', { [F.filtersJson]: '{"country":"US"}' });
  await run(c, 'campaign.pipeline');
  assert.equal((await st()).state, 'tam');
  await db.query(`UPDATE jobs SET status='succeeded', result='{"message":"TAM 9,000"}' WHERE kind='leadlist.tam'`);
  await run(c, 'campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Run Company Sample'); assert.equal((await st()).state, 'sample');

  // 4. Sample done → NO approval 1: straight to the capped pull.
  await bridgeDone(listRec, 'leadlist.sample', { [F.companyGood]: 80, [F.companyFitRate]: '80%' });
  await run(c, 'campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Expand Companies');
  assert.equal(tables[LEAD_LISTS][listRec][F.sampleApproved], true); assert.equal(tables[LEAD_LISTS][listRec][F.expansionTarget], 250);
  assert.equal((await st()).state, 'expand');

  // 5. Companies done → every contact at once (no contact-sample card), then Verify and Finalize.
  await bridgeDone(listRec, 'leadlist.expand', { [F.companyGood]: 240 });
  await run(c, 'campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Find Contacts'); assert.equal(tables[LEAD_LISTS][listRec][F.contactApproved], true);
  assert.equal((await st()).state, 'contacts');
  await bridgeDone(listRec, 'leadlist.contacts', { [F.contactGood]: 300, [F.contactFitRate]: '40%' });
  await run(c, 'campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Verify and Finalize'); assert.equal((await st()).state, 'verify');

  // 6. Verified → list_ready, one message from Ada with the counts and the sheet; nothing pressed after.
  await bridgeDone(listRec, 'leadlist.verify', { [F.leads]: 210, [F.verifyGood]: 200, [F.verifyRisky]: 10, [F.verifyBad]: 90, [F.sheetLink]: 'https://docs.google.com/spreadsheets/d/abc' });
  const done = await run(c, 'campaign.pipeline');
  assert.match(String(done.job.result.message), /plan 1: list only: verified → ready \(210 verified emails\); Ada told Alex/);
  assert.deepEqual(await st(), { state: LIST_READY, copy_state: null, decision_rec: null, decision2_rec: null });
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], null, 'nothing pressed after Verify');
  const msgs = (await db.query(`SELECT m.author, m.text, m.link, m.kind FROM hq_chat_messages m WHERE m.proactive`)).rows;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].author, 'Ada'); assert.equal(msgs[0].link, `campaigns/list/${listRec}`);
  assert.equal(msgs[0].text, ['**List ready: [XLR8] US Plumbers - DiscoLike** (Dulcy, list only).', 'Companies found: 240 usable (cap 250).', 'Contacts: 300.', 'Verified emails: 210 (MillionVerifier: 200 good, 10 risky, 90 bad).', 'Sheet: https://docs.google.com/spreadsheets/d/abc', 'Emails only: no campaign was made and nothing was sent.'].join('\n'));
  await run(c, 'campaign.pipeline');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE proactive`)).rows[0].n, 1, 'one notice, ever');
  assert.equal((await st()).state, LIST_READY, 'an end state: the pipeline leaves it');

  // Never: an approval card, Scribe, a campaign build / launch, phones, enrichment or QA.
  assert.deepEqual(cards().map(([id]) => id), [card], 'no card but the Start List Only one');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind IN ('scribe.copy','campaign.copy_approved','campaign.plan_approved','campaign.build','campaign.launch','leadlist.phones')`)).rows[0].n, 0);
  const pressed = patches.filter((p) => p.table === LEAD_LISTS).map((p) => p.fields[F.engineAction]).filter(Boolean);
  assert.deepEqual(pressed, ['Run Company Sample', 'Expand Companies', 'Find Contacts', 'Verify and Finalize']);
  assert.ok(!patches.some((p) => p.table === CAMPAIGNS), 'no Campaign record touched');
  // HQ: shown as a list only, with no buttons; no plan button presses anything on it.
  const v = (await listPlans(at() as any, db, c, { canAct: true })).plans.find((x) => x.id === 1)!;
  assert.deepEqual([v.listOnly, v.listCap, v.label, v.campaignName, v.ended, v.waiting, v.actions.length], [true, 250, 'List ready', '[XLR8] US Plumbers - DiscoLike', true, '', 0]);
  assert.match(v.summary, /^ICP: US residential plumbing/);
  const press = await pressPlanAction(at() as any, db, c, 1, { action: 'rewrite', notes: 'shorter', confirm: true }, 'Alex', true);
  assert.equal(press.status, 409);
});

test('list only: a failed list step sets the plan stuck with the plain reason (like campaign plans); no message', { skip }, async () => {
  const c = cfg({}, ['campaign.pipeline']);
  tables[LEAD_LISTS] = { recL0000000000001: { [F.engineStatus]: 'Failed', [F.engineMessage]: 'DiscoLike: out of credits' } };
  const q = await enqueue(db, { kind: 'leadlist.contacts', recordId: 'fake-c', input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='failed' WHERE id=$1`, [q.job.id]);
  tables[LEAD_LISTS].recL0000000000001[F.engineJobId] = String(q.job.id);
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, plan, list_only, list_cap, list_name) VALUES ('list:x',$1,'Dulcy','contacts','recL0000000000001','{"campaign_name":"x"}',true,100,'x')`, [DULCY]);
  const r = await run(c, 'campaign.pipeline');
  assert.match(String(r.job.result.message), /plan 1: leadlist\.contacts Failed, stopped \(see the Lead List: DiscoLike: out of credits\)/);
  assert.deepEqual((await db.query(`SELECT state, plan_error FROM campaign_plans WHERE id=1`)).rows[0], { state: 'stuck', plan_error: 'leadlist.contacts Failed, stopped (see the Lead List: DiscoLike: out of credits)' });
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n, 0);
});

test('2026-12-02: list-only names use the campaign format "[CLIENT] ICP, FILTERS - SOURCE"', async () => {
  const { listName, LIST_NAME_RE } = await import('../src/hq/chatPlan.js');
  assert.equal(listName('[XLR8] US Plumbers, $600k-$3M Rev'), '[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike');
  assert.equal(listName('[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike'), '[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike');
  assert.ok(LIST_NAME_RE.test(listName('[XLR8] US Plumbers')));
  assert.ok(!LIST_NAME_RE.test(listName('XLR8 prospect: US plumbers')), 'no [CLIENT] brackets = refused');
});

// ---------- phone numbers on a list-only list (Alex 2026-12-02: "phone numbers as well with the email") ----------
// mobile = LeadMagic Mobile Finder (the list's Get Phone Numbers step), business = DiscoGen reads each company's website
// (the list's Run Enrichment step with a ready prompt), both, or none. Prepaid credits: they run right after Verify on
// the list card's ✅, no second card.
test('list phones (pure): the kind (old true = mobile), the card text per kind, the ready lines, the business prompt the enrichment run reads', async () => {
  const { phonesKind, BUSINESS_PHONE_PROMPT, BUSINESS_PHONE_COLUMN } = await import('../src/leadlist/phones.js');
  const { listCardFields, revisedLines } = await import('../src/hq/chatPlan.js');
  const { phoneLines } = await import('../src/agents/campaignPlan.js');
  assert.equal(phonesKind(true), 'mobile', 'an older card\'s phones: true'); assert.equal(phonesKind('both'), 'both'); assert.equal(phonesKind('business'), 'business');
  assert.equal(phonesKind(undefined), 'none'); assert.equal(phonesKind(false), 'none'); assert.equal(phonesKind('fax'), 'none');
  const size = { leads: 100, companies: 538, needed: 538, capped: false, expected: 100, goal: 'Goal: 100 verified leads ≈ 538 companies.' } as any;
  const base = { agent: 'Ada', clientName: 'Dulcy', name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', size, perMobile: 5 };
  const mob = listCardFields({ ...base, phones: 'mobile' });
  assert.equal(mob[DF.fix], 'On ✅: Scout pulls up to 538 companies → owner / decision maker → MillionVerifier → mobile numbers (LeadMagic) (goal: 100 verified leads). No campaign, nothing sent.');
  assert.match(String(mob[DF.details]), /\nUses \(prepaid\): DiscoLike companies \+ contacts and MillionVerifier for up to 538 companies, LeadMagic Mobile Finder \(~5 credits per mobile found; nothing when none is found; never paid twice\), one AI call for Atlas's list plan\. No copy, no EmailBison, nothing billed\./);
  assert.doesNotMatch(String(mob[DF.details]), /Spends on/);
  const biz = listCardFields({ ...base, phones: 'business' });
  assert.match(String(biz[DF.fix]), /→ MillionVerifier → business numbers \(DiscoGen, from each company's website\) \(goal/);
  assert.match(String(biz[DF.details]), /DiscoGen \(one website read per company, for the business number\)/); assert.doesNotMatch(String(biz[DF.details]), /LeadMagic/);
  const both = listCardFields({ ...base, phones: 'both' });
  assert.match(String(both[DF.fix]), /→ MillionVerifier → business numbers \(DiscoGen, from each company's website\) → mobile numbers \(LeadMagic\) \(goal/);
  const none = listCardFields({ ...base, phones: 'none' });
  assert.match(String(none[DF.fix]), /Emails only, no campaign, nothing sent\.$/); assert.match(String(none[DF.details]), /Phone numbers: none \(emails only\)\./);
  // A revised card says what changed, on top of Issue.
  const rev = listCardFields({ ...base, phones: 'mobile', revises: { rec: 'recOLD0000000000A', notes: 'also need phone numbers', changed: '+ mobile numbers', cant: '' } });
  assert.equal(rev[DF.issue], 'Changed: + mobile numbers\nUS plumbers, owners');
  assert.deepEqual(revisedLines({ changed: 'Changed: x', cant: "Can't do: a campaign (list only)" }), ['Changed: x', "Can't do: a campaign (list only)"]);
  // The ready lines: only what the job reported; a stopped or dry step says so.
  const ok = (result: unknown) => ({ status: 'succeeded', result, error: null });
  assert.deepEqual(phoneLines('both', { leads: 60, business: ok({ enrichment: { rows: 60, stillMissing: 15, entities: 50 } }), mobile: ok({ found: 40, total: 60, credits: 200, reused: 5 }) }), [
    'Business numbers found: 45 of 60 (75%; DiscoGen, from each company\'s website; 50 companies researched). Column "Business Phone".',
    'Mobiles found: 40 of 60 (66.7%; LeadMagic Mobile Finder, 200 credits, 5 reused free). Columns "Phone" + "Phone Verified".',
  ]);
  assert.deepEqual(phoneLines('mobile', { leads: 60, mobile: ok({ dryRun: true }) }), ['Mobile numbers: dry run (leadlist.phones is not in LIVE_STAGES on the server): none looked up.']);
  assert.deepEqual(phoneLines('mobile', { leads: 60, mobile: { status: 'failed', result: null, error: 'no LeadMagic API key on the server (LEADMAGIC_API_KEY)' } }), ['Mobile numbers: stopped (no LeadMagic API key on the server (LEADMAGIC_API_KEY)). The emails are ready; "Get phone numbers" on the list tries again (never paid twice).']);
  assert.deepEqual(phoneLines('business', { leads: 0 }), ['Business numbers: none researched (no verified leads).']);
  assert.deepEqual(phoneLines('none', { leads: 60 }), []);
  const t = listReadyText({ name: 'L', client: 'Dulcy', cap: 100, fields: { [F.leads]: 60 }, phones: ['Mobiles found: 40 of 60 (x).'] });
  assert.match(t, /Verified emails: 60 [^\n]*\nMobiles found: 40 of 60 \(x\)\.\nSheet: [^\n]*\nNo campaign was made and nothing was sent\.$/);
  // The business prompt runs as is through the old enrichment run's reader: one company-scope variable, column "Business Phone",
  // and no fallback phrase (the cell stays empty when the site has no number; never invented).
  const { ENRICH_RUN_NODES } = await import('../src/leadlist/legacy/enrichNodes.js');
  const { runNode } = await import('../src/leadlist/legacy/runNode.js');
  const { fallbackPhrases } = await import('../src/stages/enrichment.js');
  const norm = await runNode(ENRICH_RUN_NODES['Normalize Enrichment Project2'], [{ id: 'recL0000000000001', fields: { 'Custom Variables Requested': BUSINESS_PHONE_PROMPT, 'Lead List Link': 'https://docs.google.com/spreadsheets/d/abc123' } }], { 'Validate Enrichment Run2': [{ recordId: 'recL0000000000001' }] });
  assert.deepEqual((norm[0] as any).variables, [{ column: BUSINESS_PHONE_COLUMN, key: 'businessPhone', scope: 'company' }]);
  assert.equal((norm[0] as any).scopeMode, 'company');
  assert.deepEqual(fallbackPhrases(BUSINESS_PHONE_PROMPT, [BUSINESS_PHONE_COLUMN]), {}, 'no fallback phrase: empty, never invented');
});

/** What the Lead List bridge does after it runs a press, with the job's own outcome (record = the list). */
async function bridgeJob(listRec: string, kind: string, o: { status?: string; result?: unknown; error?: string; engine?: string; extra?: Record<string, unknown> } = {}) {
  const q = await enqueue(db, { kind, recordId: listRec, input: {}, requestId: `bridge:${kind}:${++n}`, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status=$2, result=$3, error=$4 WHERE id=$1`, [q.job.id, o.status ?? 'succeeded', JSON.stringify(o.result ?? { message: 'ok' }), o.error ?? null]);
  Object.assign(tables[LEAD_LISTS][listRec], { [F.engineAction]: null, [F.engineStatus]: o.engine ?? 'Done', [F.engineJobId]: String(q.job.id), ...(o.extra ?? {}) });
}
/** start_list with phones → ✅ → the list-only plan, then the list as it stands just before Verify ends. */
async function listAtVerify(phones: unknown): Promise<{ card: string; listRec: string; c: Config }> {
  const c = cfg({}, ['campaign.list_only_start', 'campaign.pipeline']);
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex'); // Ada's message goes to the owner
  const out = await runStartList({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Ada', threadId: 3 }, { name: '[XLR8] US Plumbers', brief: 'US plumbers, owners', leads: 100, phones });
  const card = out.card!;
  const input = JSON.parse(String(tables[DECISIONS][card][DF.actionInput]));
  const s = await run(c, 'campaign.list_only_start', input, card);
  assert.equal(s.job.status, 'succeeded', s.job.error ?? '');
  await db.query(`DELETE FROM jobs WHERE kind='atlas.plan'`); // Atlas's planning is tested above; the list starts at Verify here
  const listRec = 'recL0000000000009';
  tables[LEAD_LISTS] = { [listRec]: { [F.name]: '[XLR8] US Plumbers - DiscoLike', [F.engineAction]: 'Verify and Finalize' } };
  await db.query(`UPDATE campaign_plans SET state='verify', lead_list_rec=$1, plan='{"campaign_name":"[XLR8] US Plumbers - DiscoLike"}' WHERE id=1`, [listRec]);
  return { card, listRec, c };
}
const VERIFIED = { [F.companyGood]: 500, [F.contactGood]: 300, [F.leads]: 60, [F.verifyGood]: 55, [F.verifyRisky]: 5, [F.verifyBad]: 40, [F.sheetLink]: 'https://docs.google.com/spreadsheets/d/abc' };

test('list phones: "mobile" flows start_list → card → plan → after Verify the list\'s Get Phone Numbers (no second card) → list_ready; Ada says "Mobiles found: N of M"', { skip }, async () => {
  const { card, listRec, c } = await listAtVerify('mobile');
  const d = tables[DECISIONS][card];
  assert.match(String(d[DF.fix]), /→ MillionVerifier → mobile numbers \(LeadMagic\) \(goal: 100 verified leads\)\. No campaign, nothing sent\.$/);
  assert.equal(JSON.parse(String(d[DF.actionInput])).phones, 'mobile');
  assert.equal((await db.query(`SELECT list_phones FROM campaign_plans WHERE id=1`)).rows[0].list_phones, 'mobile', 'the plan keeps it');
  const st = async () => (await db.query(`SELECT state FROM campaign_plans WHERE id=1`)).rows[0].state;

  await bridgeJob(listRec, 'leadlist.verify', { extra: VERIFIED });
  const r1 = await run(c, 'campaign.pipeline');
  assert.match(String(r1.job.result.message), /plan 1: list only: verified \(60 leads\) → mobile numbers \(LeadMagic Mobile Finder\)/);
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Get Phone Numbers', 'the list\'s own button (the bridge runs leadlist.phones)');
  assert.equal(await st(), 'phones');
  await run(c, 'campaign.pipeline');
  assert.equal(await st(), 'phones', 'waits for the phone step');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE proactive`)).rows[0].n, 0);

  await bridgeJob(listRec, 'leadlist.phones', { result: { found: 40, total: 60, verified: 38, credits: 200, reused: 5, message: 'Phones found: 40 of 60 (66.7%)' } });
  const r2 = await run(c, 'campaign.pipeline');
  assert.match(String(r2.job.result.message), /list only: verified → ready \(60 verified emails; Mobiles found: 40 of 60\); Ada told Alex/);
  assert.equal(await st(), LIST_READY);
  const msgs = (await db.query(`SELECT text FROM hq_chat_messages WHERE proactive`)).rows;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, ['**List ready: [XLR8] US Plumbers - DiscoLike** (Dulcy, list only).', 'Companies found: 500 usable (cap 546).', 'Contacts: 300.', 'Verified emails: 60 (MillionVerifier: 55 good, 5 risky, 40 bad).',
    'Mobiles found: 40 of 60 (66.7%; LeadMagic Mobile Finder, 200 credits, 5 reused free). Columns "Phone" + "Phone Verified".', 'Sheet: https://docs.google.com/spreadsheets/d/abc', 'No campaign was made and nothing was sent.'].join('\n'));
  assert.deepEqual(cards().map(([id]) => id), [card], 'no second (cost) card: prepaid credits, the list card\'s ✅ is the go');
  const pressed = patches.filter((p) => p.table === LEAD_LISTS).map((p) => p.fields[F.engineAction]).filter(Boolean);
  assert.deepEqual(pressed, ['Get Phone Numbers'], 'no enrichment for a mobile-only list');
});

test('list phones: "none" (and a card without the field) = emails only, straight to list_ready; an older card\'s phones: true = mobile', { skip }, async () => {
  const { card, listRec, c } = await listAtVerify(undefined);
  assert.equal((await db.query(`SELECT list_phones FROM campaign_plans WHERE id=1`)).rows[0].list_phones, 'none');
  await bridgeJob(listRec, 'leadlist.verify', { extra: VERIFIED });
  await run(c, 'campaign.pipeline');
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=1`)).rows[0].state, LIST_READY);
  assert.deepEqual(patches.filter((p) => p.table === LEAD_LISTS).map((p) => p.fields[F.engineAction]).filter(Boolean), [], 'nothing pressed after Verify');
  assert.match(String((await db.query(`SELECT text FROM hq_chat_messages WHERE proactive`)).rows[0].text), /\nEmails only: no campaign was made and nothing was sent\.$/);
  // An older card's Action Input with phones: true starts a mobile plan.
  const { listOnlyStartStage } = await import('../src/hq/chatPlan.js');
  assert.ok(listOnlyStartStage);
  const card2 = 'recOLDCARD0000001';
  const s = await run(c, 'campaign.list_only_start', { client: JSON.parse(String(tables[DECISIONS][card][DF.actionInput])).client, clientName: 'Dulcy', name: '[XLR8] Old card - DiscoLike', brief: 'US plumbers, owners', companies: 100, phones: true }, card2);
  assert.equal(s.job.status, 'succeeded', s.job.error ?? '');
  assert.match(String(s.job.result.message), /Emails, then mobile numbers \(LeadMagic\), no campaign, nothing sent\./);
  assert.equal((await db.query(`SELECT list_phones FROM campaign_plans WHERE trigger_key=$1`, [`list:${card2}`])).rows[0].list_phones, 'mobile');
});

test('list phones: "both" = business numbers first (Run Enrichment with the ready DiscoGen prompt), then mobile; a stopped mobile step still ends ready (not stuck) and says so', { skip }, async () => {
  const { BUSINESS_PHONE_PROMPT } = await import('../src/leadlist/phones.js');
  const { listRec, c } = await listAtVerify('both');
  await bridgeJob(listRec, 'leadlist.verify', { extra: VERIFIED });
  const r1 = await run(c, 'campaign.pipeline');
  assert.match(String(r1.job.result.message), /verified \(60 leads\) → business numbers \(DiscoGen, each company's website\)/);
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Run Enrichment');
  assert.equal(tables[LEAD_LISTS][listRec]['fldTYRjTrpVW27tmG'], BUSINESS_PHONE_PROMPT, 'the ready prompt in Custom Variables Requested: no AI compile step');
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=1`)).rows[0].state, 'enrich_run');

  await bridgeJob(listRec, 'leadlist.enrich', { result: { enrichment: { endpoint: 'process', entities: 50, rows: 60, stillMissing: 15 }, message: 'Enrichment complete.' } });
  const r2 = await run(c, 'campaign.pipeline');
  assert.match(String(r2.job.result.message), /business numbers done → mobile numbers \(LeadMagic Mobile Finder\)/);
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Get Phone Numbers');
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=1`)).rows[0].state, 'phones');

  await bridgeJob(listRec, 'leadlist.phones', { status: 'failed', engine: 'Failed', result: null, error: 'no LeadMagic API key on the server (LEADMAGIC_API_KEY)' });
  await run(c, 'campaign.pipeline');
  const p = (await db.query(`SELECT state, plan_error FROM campaign_plans WHERE id=1`)).rows[0];
  assert.deepEqual(p, { state: LIST_READY, plan_error: null }, 'the emails are ready: never stuck on a phone step');
  const text = String((await db.query(`SELECT text FROM hq_chat_messages WHERE proactive`)).rows[0].text);
  assert.match(text, /\nBusiness numbers found: 45 of 60 \(75%; DiscoGen, from each company's website; 50 companies researched\)\. Column "Business Phone"\.\nMobile numbers: stopped \(no LeadMagic API key on the server \(LEADMAGIC_API_KEY\)\)\. The emails are ready; "Get phone numbers" on the list tries again \(never paid twice\)\.\n/);
  assert.equal(cards().length, 1, 'still only the list card');
});

// 2026-12-02 (Alex): a list for someone who is not our client, or a free list, goes under Dulcy Free Campaigns, not Dulcy.
test('prospect / free lists filed under Dulcy move to Dulcy Free Campaigns (pure)', async () => {
  const { prospectUnderDulcy, PROSPECT_CLIENT } = await import('../src/hq/chatPlan.js');
  assert.equal(PROSPECT_CLIENT, 'Dulcy Free Campaigns');
  assert.equal(prospectUnderDulcy('Dulcy', '[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike'), true);
  assert.equal(prospectUnderDulcy('Dulcy', '[Dulcy] US B2B Manufacturers - DiscoLike'), false, 'Dulcy\'s own list stays');
  assert.equal(prospectUnderDulcy('Human Marketing', '[Human Marketing] DTC - DiscoLike'), false, 'a client\'s list stays');
});
