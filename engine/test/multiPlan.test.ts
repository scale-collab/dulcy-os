// Several campaign plans per client, and starting one from chat (Alex, 2026-11-30): "Why can't you help me make
// campaigns? … what do you mean a client can only have 1 plan in progress at a time? Why? I can't make 3 campaigns at
// once for the same client? That doesn't make any sense."
// The cap (PLANS_PER_CLIENT_MAX), a double press = one plan, Atlas's own triggers, separate Campaign records, list
// exclusions across a client's plans, no inbox handed to two plans, and start_plan in Ada's / Atlas's owner chats.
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
import { ACTIVE, CP, freeInboxes, gmgSender, inboxPool, senderOfEmail, type PlanT } from '../src/agents/campaignPlan.js';
import { IN_PROGRESS, campaignsOnTheWay, capRefusal, siblingDomains } from '../src/campaign/siblings.js';
import { createPlan } from '../src/hq/centerActions.js';
import { _resetCampaignsCache, clientIndex } from '../src/hq/campaigns.js';
import { buildInput, F } from '../src/airtable/bridge.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { chatTurn, type ChatModel } from '../src/hq/chat.js';
import { runStartPlan } from '../src/hq/chatPlan.js';
import { upsertUser } from '../src/hq/auth.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const WS = 'tblcjRBGJEWh5KgOt';
const ACCOUNTS = 'tblMSOBJ0wMgxSg4l';
const AX = { email: 'fldRYSB93NNdBc4Js', client: 'flduDcGap2GSsqUia', status: 'fldzPjNciWil86nkI', emailStatus: 'fldvyAN2hm6gmfG86', campaigns: 'fldJJWRwowtWJhIfg', emailId: 'fldR19WUqSSBVQcPO', warmup: 'fldzAnqlrgiM6iIg5' };
const CSTATUS = 'fldZABZwE9SmnwMv3';
const ACME = 'recW0000000000001', OTHER = 'recW0000000000002';

test('several plans (pure): the in-progress states are the pipeline\'s own; the cap message', () => {
  assert.deepEqual([...IN_PROGRESS].sort(), [...ACTIVE].sort());
  assert.equal(capRefusal('Acme', [{ id: 1 }, { id: 2 }], 5), null);
  assert.equal(capRefusal('Acme', [{ id: 1 }, { id: 2 }, { id: 3 }], 3), 'Acme already has 3 campaign plans in progress (plans #1, #2, #3; the most at once is 3, PLANS_PER_CLIENT_MAX). Approve, finish or stop one first.');
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv).plansPerClientMax, 5, 'default 5');
});

// ---------- Fake world ----------
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
// The planner asks with every field required (empty allowed; 'Schema is too complex' fix, 2026-11-30 ET).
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
      const table = u.pathname.split('/')[4]; const rows = (tables[table] ??= {});
      if (req.method === 'GET') {
        const f = u.searchParams.get('filterByFormula') ?? '';
        const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
        const live = /\{Campaign Status\}='Active'/.test(f) && table === CAMPAIGNS;
        const list = Object.entries(rows).filter(([rid, r]) => (!ids.length || ids.includes(rid)) && (!live || ['Active', 'Uploaded'].includes(String(r[CSTATUS]))));
        return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields, createdTime: '2026-11-01T00:00:00.000Z' })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
        if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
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
    [WS]: { [ACME]: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7, Status: 'Active', 'Client Type': 'Paying Client' }, [OTHER]: { Name: 'Bravo Roofing', ID: 8, Status: 'Active', 'Client Type': 'Paying Client' } },
    [CAMPAIGNS]: {},
  };
  claudeAnswers = []; claudeCalls = []; _resetCampaignsCache();
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, campaign_plans, lead_companies, hq_auto_launch, hq_settings_log, hq_users, hq_chat_threads, hq_chat_messages RESTART IDENTITY CASCADE');
});
function cfg(over: Partial<Config> = {}, stage = 'campaign.pipeline'): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [stage], knowledgeDir: REPO, atlasCampaignsOn: true, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, ...over };
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
const acmeKey = () => clientIndex([{ id: ACME, fields: { Name: 'Acme', Status: 'Active' } } as any]).get(ACME)!.key;
async function run(c: Config, kind: string, input: Record<string, unknown> = {}, recordId = `${kind}-${Math.random()}`) {
  const q = await enqueue(db, { kind, recordId, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
const plan = (ws: string, state: string, extra: Record<string, unknown> = {}) => db.query(
  `INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan) VALUES ($1,$2,'Acme',$3,$4,$5,$6) RETURNING id`,
  [`t:${Math.random()}`, ws, state, extra.list ?? null, extra.camp ?? null, extra.plan ? JSON.stringify(extra.plan) : null]).then((r) => Number(r.rows[0].id));

// ---------- New campaign (HQ) ----------
test('New campaign: 3 plans for one client at once; the same brief twice in a minute = one plan; the cap refuses with a clear message; ended plans do not count', { skip }, async () => {
  const c = cfg({ plansPerClientMax: 3 });
  for (const brief of ['US roofers, missed calls', 'Dentists in Texas', 'HVAC owners, speed to lead']) {
    const r = await createPlan(at(), db, c, { client: acmeKey(), brief, confirm: true }, 'Alex');
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans WHERE ws_rec=$1 AND state='planning'`, [ACME])).rows[0].n, 3);
  const keys = (await db.query(`SELECT trigger_key FROM campaign_plans`)).rows.map((r) => r.trigger_key);
  assert.equal(new Set(keys).size, 3, 'one trigger key per plan');
  const four = await createPlan(at(), db, c, { client: acmeKey(), brief: 'Plumbers', confirm: true }, 'Alex');
  assert.equal(four.status, 409);
  assert.match(String((four.body as any).error), /^Acme already has 3 campaign plans in progress \(plans #1, #2, #3; the most at once is 3, PLANS_PER_CLIENT_MAX\)/);
  await db.query(`UPDATE campaign_plans SET state='rejected' WHERE id=1`);
  const again = await createPlan(at(), db, c, { client: acmeKey(), brief: 'Plumbers', confirm: true }, 'Alex');
  assert.equal(again.status, 200, 'a stopped plan frees a place');
  const dup = await createPlan(at(), db, c, { client: acmeKey(), brief: 'Dentists in Texas', confirm: true }, 'Alex');
  assert.equal(dup.status, 409, 'cap reached again');
  await db.query(`UPDATE campaign_plans SET state='live' WHERE id=2`);
  const twice = await createPlan(at(), db, c, { client: acmeKey(), brief: 'Plumbers', confirm: true }, 'Alex');
  assert.equal(twice.status, 409);
  assert.match(String((twice.body as any).error), /A plan with this brief was just started for this client/);
});

// ---------- Atlas's own triggers ----------
test('Atlas\'s triggers: a client with a plan in progress still gets plans for its other campaigns past 60%, up to the cap', { skip }, async () => {
  tables[CAMPAIGNS] = Object.fromEntries([1, 2, 3].map((i) => [`recC000000000000${i}`, { [CP.name]: `Acme v${i}`, [CP.client]: [ACME], [CP.sent]: 1000, [CP.interested]: 10, [CP.progress]: 65, [CP.status]: 'Active' }]));
  tables[CAMPAIGNS].recC0000000000009 = { [CP.name]: 'Bravo v1', [CP.client]: [OTHER], [CP.sent]: 1000, [CP.interested]: 10, [CP.progress]: 10, [CP.status]: 'Active' };
  await plan(ACME, 'approval1');
  const c = cfg({ plansPerClientMax: 3, campaignPlansMaxOpen: 10 });
  const r1 = await run(c, 'campaign.pipeline');
  assert.equal(r1.job.status, 'succeeded', r1.job.error ?? '');
  assert.match(String(r1.job.result.message), /plan 2 started for Acme \(next:recC0000000000001\)/);
  const r2 = await run(c, 'campaign.pipeline');
  assert.match(String(r2.job.result.message), /plan 3 started for Acme \(next:recC0000000000002\)/);
  const r3 = await run(c, 'campaign.pipeline');
  assert.doesNotMatch(String(r3.job.result.message), /started for Acme/, 'the cap (3 in progress) holds the third trigger');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans WHERE ws_rec=$1`, [ACME])).rows[0].n, 3);
});

const PLAN: PlanT = {
  move: 'new_vertical', why_move: 'x', campaign_name: '[Acme] US Roofers', icp: 'US roofers', targeting: 'US roofers 11-50', persona: 'Owners', pain: 'p', dream_outcome: 'd', proof: 'UNKNOWN', structure: 'Question → Proof → CTA',
  angles: [{ name: 'a', tests: 'pain point', hypothesis: 'h' }, { name: 'b', tests: 'USP', hypothesis: 'h' }], objections_to_preempt: [], lead_goal: 2000, questions_for_alex: [],
};

test('atlas.plan: a sibling plan\'s Campaign record is never reused (same name), and Atlas is told about the other plans', { skip }, async () => {
  tables[CAMPAIGNS] = { recCSIB0000000001: { [CP.name]: PLAN.campaign_name, [CP.client]: [ACME] } };
  await plan(ACME, 'expand', { camp: 'recCSIB0000000001', list: 'recLSIB0000000001', plan: PLAN });
  const id = await plan(ACME, 'planning');
  claudeAnswers = [PLAN];
  const j = await run(cfg({}, 'atlas.plan'), 'atlas.plan', { planId: id });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  const row = (await db.query('SELECT campaign_rec, lead_list_rec FROM campaign_plans WHERE id=$1', [id])).rows[0];
  assert.notEqual(row.campaign_rec, 'recCSIB0000000001', 'its own Campaign record');
  assert.ok(tables[CAMPAIGNS][row.campaign_rec], 'a new Campaign record was made');
  assert.notEqual(row.lead_list_rec, 'recLSIB0000000001');
  assert.match(JSON.stringify(claudeCalls[0].messages), /Other campaign plans for this client in progress right now \(their companies are kept out of this list automatically\): \[Acme\] US Roofers\./);
});

// ---------- Lists: no company twice ----------
test('lists: a sibling plan\'s usable companies are excluded from this list\'s sample and expansion; not cut ones, not ended plans, not other clients', { skip }, async () => {
  await plan(ACME, 'filters', { list: 'recLME00000000001' });
  await plan(ACME, 'verify', { list: 'recLSIB0000000001' });
  await plan(ACME, 'rejected', { list: 'recLOLD0000000001' });
  await plan(OTHER, 'verify', { list: 'recLOTH0000000001' });
  const add = (list: string, domain: string, tier: string) => db.query(`INSERT INTO lead_companies (list_id, domain, tier, data, batch) VALUES ($1,$2,$3,'{}',0)`, [list, domain, tier]);
  await add('recLSIB0000000001', 'roof-a.com', 'Tier 1'); await add('recLSIB0000000001', 'roof-b.com', 'Tier 2'); await add('recLSIB0000000001', 'cut.com', 'Cut');
  await add('recLOLD0000000001', 'old.com', 'Tier 1'); await add('recLOTH0000000001', 'other-client.com', 'Tier 1'); await add('recLME00000000001', 'mine.com', 'Tier 1');
  assert.deepEqual((await siblingDomains(db, 'recLME00000000001')).sort(), ['roof-a.com', 'roof-b.com']);
  assert.deepEqual(await siblingDomains(db, 'recLNOPLAN0000001'), [], 'a list that is not a plan\'s has none');
  const rec = { id: 'recLME00000000001', fields: { [F.filtersJson]: '{"country":"US"}', [F.client]: [ACME], [F.sampleSize]: 100, [F.sampleApproved]: true, [F.expansionTarget]: 1000 } } as any;
  const sample = await buildInput(db, at() as any, rec, 'leadlist.sample');
  assert.deepEqual((sample.excludedDomains as string[]).sort(), ['roof-a.com', 'roof-b.com']);
  const expand = await buildInput(db, at() as any, rec, 'leadlist.expand');
  assert.deepEqual((expand.excludedDomains as string[]).sort(), ['roof-a.com', 'roof-b.com']);
  const lone = await buildInput(db, at() as any, { ...rec, id: 'recLOTH0000000001' }, 'leadlist.sample');
  assert.equal(lone.excludedDomains, undefined, 'no siblings = the input is as before');
});

// ---------- Inboxes: never one inbox for two plans ----------
test('inboxes: an inbox already picked for a sibling plan on its way to live is not free for another', { skip }, async () => {
  const inbox = (campaigns: string[]) => ({ [AX.client]: [ACME], [AX.status]: 'Healthy', [AX.emailStatus]: 'connected', [AX.campaigns]: campaigns, [AX.emailId]: 1, [AX.warmup]: 90 });
  tables[ACCOUNTS] = { recI0000000000001: inbox(['recCA000000000001']), recI0000000000002: inbox([]), recI0000000000003: inbox(['recCLIVE000000001']) };
  tables[CAMPAIGNS] = { recCA000000000001: { [CSTATUS]: 'Draft' }, recCB000000000001: { [CSTATUS]: 'Draft' }, recCLIVE000000001: { [CSTATUS]: 'Active' } };
  await plan(ACME, 'building', { camp: 'recCA000000000001' });
  await plan(ACME, 'spintax', { camp: 'recCB000000000001' });
  const way = await campaignsOnTheWay(db, 'recCB000000000001');
  assert.deepEqual([...way], ['recCA000000000001']);
  assert.deepEqual(await freeInboxes(at(), ACME, 'recCB000000000001'), ['recI0000000000001', 'recI0000000000002'], 'before: the sibling\'s inbox looked free (its campaign is not Active yet)');
  assert.deepEqual(await freeInboxes(at(), ACME, 'recCB000000000001', way), ['recI0000000000002'], 'now: only the untaken inbox');
  // A hand-built campaign on its way to live holds its inboxes the same way.
  await db.query(`INSERT INTO hq_auto_launch (campaign_rec, state) VALUES ('recCH000000000001','building')`);
  assert.ok((await campaignsOnTheWay(db, 'recCB000000000001')).has('recCH000000000001'));
});

// ---------- Inboxes: Available first, then Releasing Soon (Alex 2026-12-07) ----------
test('inboxes: Available first, then Releasing Soon most-finished first; never Sending, Reserved Next or a split parent\'s hold', { skip }, async () => {
  const inbox = (campaigns: string[]) => ({ [AX.client]: [ACME], [AX.status]: 'Healthy', [AX.emailStatus]: 'connected', [AX.campaigns]: campaigns, [AX.emailId]: 1, [AX.warmup]: 90 });
  const NAME = 'fldSsb4QjS9UyvKhj'; const PROG = 'fldGM1f8fNNu6ODo2'; const STAGE = 'fldOVJmlGWxW1dveo';
  tables[ACCOUNTS] = {
    recI0000000000001: inbox(['recC70000000000001']), // releasing (70%)
    recI0000000000002: inbox(['recC99000000000001']), // releasing (99%): before the 70% one
    recI0000000000003: inbox([]), // available
    recI0000000000004: inbox(['recCSEND000000001']), // sending (30%): never
    recI0000000000005: inbox(['recCRES0000000001']), // reserved next (Build Ready): never
    recI0000000000006: inbox(['recCDONE000000001']), // live but 100%: finished = available
    recI0000000000007: inbox(['recCPAR0000000001', 'recCPART000000001']), // split parent (Build Ready) + its 80% live part
    recI0000000000008: inbox(['recC99000000000001', 'recCSEND000000001']), // one 99% + one 30%: still sending
  };
  tables[CAMPAIGNS] = {
    recC70000000000001: { [NAME]: 'A', [CSTATUS]: 'Active', [PROG]: 0.7 },
    recC99000000000001: { [NAME]: 'B', [CSTATUS]: 'Active', [PROG]: 0.99 },
    recCSEND000000001: { [NAME]: 'C', [CSTATUS]: 'Active', [PROG]: 0.3 },
    recCRES0000000001: { [NAME]: 'D', [CSTATUS]: 'Draft', [STAGE]: 'Build Ready' },
    recCDONE000000001: { [NAME]: 'E', [CSTATUS]: 'Active', [PROG]: 1 },
    recCPAR0000000001: { [NAME]: 'MJJ FL', [CSTATUS]: 'Draft', [STAGE]: 'Build Ready' },
    recCPART000000001: { [NAME]: 'MJJ FL - Generic Emails', [CSTATUS]: 'Active', [PROG]: 0.8 },
  };
  const p = await inboxPool(at(), ACME, 'recCNEW0000000001');
  assert.deepEqual(p.ids, ['recI0000000000003', 'recI0000000000006', 'recI0000000000002', 'recI0000000000007', 'recI0000000000001']);
  assert.deepEqual([p.available, p.releasing], [2, 3]);
  assert.deepEqual(await freeInboxes(at(), ACME, 'recCNEW0000000001'), p.ids, 'the same list');
});

// ---------- Global Media Group: one sender per vertical (Alex 2026-12-09) ----------
test('gmgSender: each GMG vertical has its own sender; other clients get none', () => {
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Sports Brands Lookalike'), 'dan');
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Mobile Apps Lookalike'), 'jack');
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Consumer Tech Lookalike'), 'hugh');
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Beauty & Wellness OV2'), 'may');
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Home & Lifestyle - Direct Emails'), 'harriet');
  assert.equal(gmgSender('Fashion brands UK', 'Global Media Group'), 'harriet', 'the client name is enough');
  assert.equal(gmgSender('[Lead Flo] US Sports Clubs'), '', 'not GMG');
  assert.equal(gmgSender('[GLOBALMEDIAGROUP LTD] Misc'), '', 'no vertical: the normal pool');
  assert.equal(senderOfEmail('Dan.Parker@scrollstop.co'), 'dan');
  assert.equal(senderOfEmail('may@scrollstop.co'), 'may');
});

test('inboxes: a GMG campaign is offered only its vertical\'s sender\'s inboxes', { skip }, async () => {
  const inbox = (email: string) => ({ [AX.client]: [ACME], [AX.status]: 'Healthy', [AX.emailStatus]: 'connected', [AX.campaigns]: [], [AX.emailId]: 1, [AX.warmup]: 90, [AX.email]: email });
  tables[ACCOUNTS] = {
    recI0000000000001: inbox('dan@scroll.co'),
    recI0000000000002: inbox('dan.parker@scroll.co'),
    recI0000000000003: inbox('may@scroll.co'),
    recI0000000000004: inbox('jack.ross@scroll.co'),
  };
  tables[CAMPAIGNS] = {};
  assert.deepEqual((await inboxPool(at(), ACME, 'recCNEW0000000001', new Set(), '[GLOBALMEDIAGROUP LTD] Sports Lookalike')).ids, ['recI0000000000001', 'recI0000000000002']);
  assert.deepEqual((await inboxPool(at(), ACME, 'recCNEW0000000001', new Set(), 'Beauty brands', 'Global Media Group')).ids, ['recI0000000000003']);
  assert.equal((await inboxPool(at(), ACME, 'recCNEW0000000001', new Set(), '[Acme] Sports Lookalike')).ids.length, 4, 'other clients: every inbox');
});

// ---------- start_plan from chat ----------
test('start_plan: Ada / Atlas in Alex\'s chat start a plan like New campaign (audit "Alex via chat (Atlas)"); members, other agents and asked agents cannot', { skip }, async () => {
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
  const alex = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const josh = { id: 2, email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };
  const seen: { tools: string[]; stable: string[] }[] = [];
  let script: any[] = [];
  const model: ChatModel = async (stable, _v, _m, tools) => { seen.push({ tools: tools.map((t) => t.name), stable }); return script.shift() ?? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }; };
  const startCall = (client: string, brief: string) => ({ content: [{ type: 'tool_use', id: `t${Math.random()}`, name: 'start_plan', input: { client, brief } }], stop_reason: 'tool_use' });
  const c = cfg();
  script = [startCall('acme', 'US roofers, missed calls angle'), startCall('acme', 'Dentists in Texas'), { content: [{ type: 'text', text: 'Started 2 plans for Acme: #1 US roofers, #2 Dentists in Texas.' }], stop_reason: 'end_turn' }];
  const r = await chatTurn({ db, cfg: c, at: at() as any, model, user: alex }, { agent: 'Atlas', message: 'Make 2 campaigns for Acme: US roofers (missed calls) and dentists in Texas' });
  assert.ok(seen[0].tools.includes('start_plan'));
  assert.match(seen[0].stable[0], /Start a campaign plan ONLY when Alex asks you to in this chat/);
  assert.deepEqual(r.reply.tools.map((t) => t.note), ['new campaign started for Acme', 'new campaign started for Acme']);
  const rows = (await db.query(`SELECT id, ws_rec, state, brief FROM campaign_plans ORDER BY id`)).rows;
  assert.deepEqual(rows.map((x) => [x.ws_rec, x.state, x.brief]), [[ACME, 'planning', 'US roofers, missed calls angle'], [ACME, 'planning', 'Dentists in Texas']]);
  const audit = (await db.query(`SELECT actor, action, changes FROM hq_settings_log ORDER BY id`)).rows;
  assert.deepEqual(audit.map((a) => [a.actor, a.action]), [['Alex via chat (Atlas)', 'center:plan-create'], ['Alex via chat (Atlas)', 'center:plan-create']]);
  // The tool result gives the plan and a link.
  const out = await runStartPlan({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Ada' }, { client: 'Acme', brief: 'HVAC owners' });
  assert.equal((out.data as any).plan, 'plan #3'); assert.match((out.data as any).link, /^#\/campaigns\/all\//);
  // Unclear client: nothing started, the agent asks.
  tables[WS].recW0000000000003 = { Name: 'Acorn Dental', ID: 9, Status: 'Active' }; _resetCampaignsCache();
  const two = await runStartPlan({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Atlas' }, { client: 'acorn dental', brief: 'x y z' });
  assert.equal((two.data as any).started, true, 'a precise name picks one');
  const amb = await runStartPlan({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Atlas' }, { client: 'ac', brief: 'x y z' });
  assert.equal((amb.data as any).started, false); assert.match((amb.data as any).ask_alex, /ask Alex which one/);
  // Refused: a member, another agent, an asked agent, ATLAS_CAMPAIGNS off.
  await assert.rejects(runStartPlan({ db, cfg: c, at: at() as any, owner: false, asked: false, agent: 'Atlas' }, { client: 'Acme', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartPlan({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Riley' }, { client: 'Acme', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartPlan({ db, cfg: c, at: at() as any, owner: true, asked: true, agent: 'Atlas' }, { client: 'Acme', brief: 'x y z' }), /Alex's own chat only/);
  await assert.rejects(runStartPlan({ db, cfg: { ...c, atlasCampaignsOn: false }, at: at() as any, owner: true, asked: false, agent: 'Atlas' }, { client: 'Bravo', brief: 'x y z' }), /ATLAS_CAMPAIGNS=on/);
  seen.length = 0; script = [];
  await chatTurn({ db, cfg: c, at: at() as any, model, user: josh }, { agent: 'Atlas', message: 'start a campaign' });
  assert.ok(!seen[0].tools.includes('start_plan'), 'a member\'s chat has no start_plan');
  seen.length = 0;
  await chatTurn({ db, cfg: c, at: at() as any, model, user: alex }, { agent: 'Riley', message: 'start a campaign' });
  assert.ok(!seen[0].tools.includes('start_plan'), 'Riley has no start_plan');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM campaign_plans`)).rows[0].n, 4, 'only the 4 Alex asked for');
});
