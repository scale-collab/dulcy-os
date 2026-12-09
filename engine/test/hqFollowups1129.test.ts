// Alex's follow-up answers, 2026-11-29 (after HQ round 9):
//   1. a client approval on a hand-built campaign prepares the sequence by itself (the plan's own step), the
//      "Prepare sequence" button is gone, "Retry prepare sequence" only when that step failed or does not run;
//   5. reply handling in the calculator = Echo's own measured AI cost per reply (tokens recorded per call);
//   6. signed contract = Won in Close AND Airtable Sales Data, in one step; the catch-up sets the missing side.
// (2 "Launch next campaign by" is in hqRound9Campaigns.test.ts, 4 the calculator's one decimal in salesRound9.test.ts.)
// Fake Airtable, fake Close, fake Claude, own Postgres. No real service is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { memAirtable, type Tables } from './fakes/airtableMem.js';
import { approvedSequenceUpdate, clientApprovedWaiting, AP } from '../src/campaign/approvedPrepare.js';
import { CC } from '../src/agents/scribe.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';
import { autoPrepareRow, externalWaitPrint, handBuiltApprovals, waitsChanged } from '../src/agents/campaignPlan.js';
import { autoPrepareOf, campaignDo } from '../src/hq/centerParity.js';
import { CAMPAIGNS_T } from '../src/hq/campaigns.js';
import { createClaude, usageOf } from '../src/providers/claude.js';
import { echoReplyCost, recordEchoUsage, replyCostOf, REPLY_COST } from '../src/hq/replyCost.js';
import { calcAverages, priceCalc, withOverrides } from '../src/hq/pricingCalc.js';
import { createCloseClient, type CloseOpportunity, type ClosePipeline } from '../src/providers/close.js';
import { buildDeals, CF as KF, CONTRACTS_T, SALES_T, SF, type SalesSource } from '../src/hq/sales.js';
import { closeWonPlan, salesWonPlan, signedItems, signedWonSync } from '../src/hq/signedWon.js';
import { closeSideOf, markWonBulk, wonCandidates, type HistoryRow } from '../src/hq/salesHistory.js';
import { salesRowOf, WON_FIELDS } from '../src/hq/wonSync.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query(`DELETE FROM hq_auto_prepare; DELETE FROM hq_auto_launch; DELETE FROM campaign_plans; DELETE FROM hq_signed_won; DELETE FROM echo_ai_usage WHERE kind <> 'start'`);
});
const cfg = (o: Partial<Config> = {}): Config => ({ ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test', EMAILGUARD_API_KEY: 'k' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...o });

// ---------- 1. client approval → sequence, by the engine ----------
const C = (id: string) => `recCamp${id.padStart(10, '0')}`;
const S1 = CAMPAIGN_FIELDS['Campaign Subject 1 Version 1'], S2 = CAMPAIGN_FIELDS['Campaign Subject 1 Version 2'];
const B1 = CAMPAIGN_FIELDS['Campaign Body 1 Version 1'], B2 = CAMPAIGN_FIELDS['Campaign Body 1 Version 2'];
const B21 = CAMPAIGN_FIELDS['Campaign Body 2 Version 1'];
const camp = (o: Record<string, unknown> = {}) => ({
  [AP.name]: 'Hand built', [AP.status]: 'Draft', [CC.workflow]: 'Client Review', [CC.submittedAt]: '2026-11-27T15:00:00.000Z',
  [CC.clientFeedback]: ['Approve Campaign'],
  [CC.review[0].subject]: 'Variant 1: quick idea\nVariant 2: roof leads', [CC.review[0].body]: 'Variant 1\nHi {FIRST_NAME}, one.\n\nVariant 2\nHi {FIRST_NAME}, two.',
  [CC.review[1].subject]: '', [CC.review[1].body]: 'Following on {COMPANY}.', ...o,
});

// The engine spintax path needs an EmailGuard key (2026-12-09); without one the n8n path stays.
process.env.EMAILGUARD_API_KEY ??= 'test-key';
test('approved copy → sequence: the plan\'s step as one update (every variant, approval recorded, spintax asked); never without copy', () => {
  const f = camp();
  assert.deepEqual(clientApprovedWaiting(f), { ok: true, why: '' });
  const u = approvedSequenceUpdate(f, null, new Date('2026-11-29T15:00:00Z'));
  assert.deepEqual([u[S1], u[S2], u[B1], u[B2], u[B21]], ['quick idea', 'roof leads', 'Hi {FIRST_NAME}, one.', 'Hi {FIRST_NAME}, two.', 'Following on {COMPANY}.']);
  assert.equal(u[CC.variants[0]], '2');
  assert.equal(u[CC.approvalSource], 'Client approved');
  assert.equal(u[CC.workflow], 'Spintax in Progress', 'the same stage the pipeline moves to (spintax automation)');
  // Engine spintax (ENGINE_SPINTAX default on, 2026-12-09): the engine job is pressed, not the n8n automation.
  assert.equal(u[AP.createSpintax], false);
  assert.equal(u[AP.engineAction], 'Create Spintax');
  assert.equal(JSON.parse(String(u[AP.automationRequest])).kind, 'spintax');
  assert.throws(() => approvedSequenceUpdate(camp({ [CC.review[0].body]: '', [CC.review[0].subject]: '' }), null), /No approved Email 1 copy/);
  // Not waiting: not approved yet, the newest answer asks for changes, an exception, or another stage.
  assert.equal(clientApprovedWaiting(camp({ [CC.clientFeedback]: [] })).ok, false);
  assert.equal(clientApprovedWaiting(camp({ [CC.clientFeedback]: ['Approve Campaign', 'Request Changes'] })).ok, false, 'the newest answer decides');
  assert.equal(clientApprovedWaiting(camp({ [CC.clientFeedback]: ['Request Changes', 'Approve Campaign'] })).ok, true);
  assert.equal(clientApprovedWaiting(camp({ [CC.exception]: true })).ok, false);
  assert.equal(clientApprovedWaiting(camp({ [CC.workflow]: 'Spintax in Progress' })).ok, false);
});

test('hand-built campaign: the client approves → the engine prepares it once; a plan\'s campaign, an unapproved one and a dry run are left alone', { skip }, async () => {
  const tables: Tables = { [CAMPAIGNS_T]: { [C('1')]: camp(), [C('2')]: camp({ [AP.name]: 'Plan one' }), [C('3')]: camp({ [AP.name]: 'Waiting', [CC.clientFeedback]: [] }) } };
  const at = memAirtable(tables);
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec) VALUES ('t-hb','recWs000000000001','Acme','client_review',$1)`, [C('2')]);
  const dry = await handBuiltApprovals(db, at, { dryRun: true, jobId: null });
  assert.deepEqual(dry, ['Hand built: client approved → would put the approved copy into the sequence and ask for the spintax (dry run)']);
  assert.ok(!at.calls.some((c) => c.startsWith('update')), 'a dry run writes nothing');
  const r = await handBuiltApprovals(db, at, { dryRun: false, jobId: 7 });
  assert.deepEqual(r, ['Hand built: client approved → approved copy in the sequence, spintax requested']);
  assert.equal(tables[CAMPAIGNS_T][C('1')][CC.workflow], 'Spintax in Progress');
  assert.equal(tables[CAMPAIGNS_T][C('1')][S2], 'roof leads');
  assert.equal(tables[CAMPAIGNS_T][C('2')][CC.workflow], 'Client Review', "the plan's campaign: Atlas's plan does it");
  assert.equal(tables[CAMPAIGNS_T][C('3')][CC.workflow], 'Client Review', 'not approved: untouched');
  assert.equal((await autoPrepareRow(db, C('1')))?.state, 'done');
  // Run again (even if the stage were put back): the same approval round is never prepared twice.
  tables[CAMPAIGNS_T][C('1')][CC.workflow] = 'Client Review';
  assert.deepEqual(await handBuiltApprovals(db, at, { dryRun: false, jobId: 8 }), []);
  // A new review round (sent for approval again, approved again) is a new step.
  tables[CAMPAIGNS_T][C('1')][CC.submittedAt] = '2026-11-30T15:00:00.000Z';
  assert.equal((await handBuiltApprovals(db, at, { dryRun: false, jobId: 9 })).length, 1);
  // The bridge sees a hand-built campaign's approval as a change (the pipeline starts now).
  tables[CAMPAIGNS_T][C('3')][CC.workflow] = 'Client Review';
  const before1 = await externalWaitPrint(db, at);
  tables[CAMPAIGNS_T][C('3')][CC.clientFeedback] = ['Approve Campaign'];
  assert.equal(waitsChanged(before1, await externalWaitPrint(db, at)), true);
});

test('HQ: a failed automatic step shows Retry prepare sequence, which runs the same step; "off" when the pipeline does not run here', { skip }, async () => {
  const tables: Tables = { [CAMPAIGNS_T]: { [C('4')]: camp({ [CC.review[0].body]: '', [CC.review[0].subject]: '' }) } };
  const at = memAirtable(tables);
  const on = { atlasCampaignsOn: true, dryRun: false, liveStages: [] };
  assert.deepEqual((await autoPrepareOf(db, C('4'), tables[CAMPAIGNS_T][C('4')], on))?.state, 'waiting');
  assert.deepEqual((await autoPrepareOf(db, C('4'), tables[CAMPAIGNS_T][C('4')], { atlasCampaignsOn: true, dryRun: true, liveStages: [] }))?.state, 'off');
  const r = await handBuiltApprovals(db, at, { dryRun: false, jobId: 1 });
  assert.match(r[0], /not prepared \(No approved Email 1 copy/);
  const p = await autoPrepareOf(db, C('4'), tables[CAMPAIGNS_T][C('4')], on);
  assert.equal(p?.state, 'failed');
  assert.match(p!.message, /No approved Email 1 copy/);
  assert.deepEqual(await handBuiltApprovals(db, at, { dryRun: false, jobId: 2 }), [], 'a failure is not retried on every run');
  // Retry with no copy still fails (and says why); after the copy is fixed it prepares.
  const c = cfg();
  const bad = await campaignDo(at as any, db, c, C('4'), { action: 'retry-prepare', confirm: true }, 'Alex');
  assert.equal(bad.status, 409);
  tables[CAMPAIGNS_T][C('4')][CC.review[0].subject] = 'quick idea'; tables[CAMPAIGNS_T][C('4')][CC.review[0].body] = 'Hi {FIRST_NAME}.';
  const good = await campaignDo(at as any, db, c, C('4'), { action: 'retry-prepare', confirm: true }, 'Alex');
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(tables[CAMPAIGNS_T][C('4')][CC.workflow], 'Spintax in Progress');
  assert.equal(await autoPrepareOf(db, C('4'), tables[CAMPAIGNS_T][C('4')], on), null, 'prepared: nothing left to show');
  const again = await campaignDo(at as any, db, c, C('4'), { action: 'retry-prepare', confirm: true }, 'Alex');
  assert.equal(again.status, 409, 'nothing to prepare twice');
});

// ---------- 5. Echo's AI cost per reply ----------
test('reply cost: measured from Echo\'s calls; UNKNOWN until 20 drafts or while a price is missing (never invented)', () => {
  const prices = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
  const t = { calls: 30, replies: 20, input: 2_000_000, output: 200_000, cacheRead: 1_000_000, cacheWrite: 0 };
  const r = replyCostOf(t, prices, '2026-11-29T15:00:00Z');
  // (2M × 5 + 0.2M × 25 + 1M × 0.5) / 1M = $15.50 for 20 replies = $0.775 a reply.
  assert.equal(r.value, 0.775);
  assert.equal(r.unknown, '');
  assert.match(r.note, /\$15\.50 for 30 Claude calls .* ÷ 20 replies drafted/);
  const few = replyCostOf({ ...t, replies: 19 }, prices, '2026-11-29T15:00:00Z');
  assert.deepEqual([few.value, few.unknown], [null, 'measuring since 11/29/2026: 19 of 20 drafts recorded']);
  const noPrice = replyCostOf(t, { input: 5 }, '2026-11-29T15:00:00Z');
  assert.equal(noPrice.value, null);
  assert.match(noPrice.unknown, /set CLAUDE_PRICE_OUTPUT_PER_MTOK, CLAUDE_PRICE_CACHE_READ_PER_MTOK \(dollars per million tokens\)/, 'the missing config values are named (cache write not used: not needed)');
  assert.equal(REPLY_COST.minSamples, 20);
  // The calculator: Live when measured; UNKNOWN = left out of Dulcy's cost and said so; typed by the owner = used.
  const live = calcAverages(null, null, 2.5, r);
  const rh = live.find((a) => a.key === 'replyHandling')!;
  assert.deepEqual([rh.source, rh.value, rh.unknown], ['live', 0.775, undefined]);
  const calc = priceCalc({ mode: 'meetings', amount: 7 }, live);
  // 7 meetings → 15,556 emails → 233.33 replies × $0.775 = $180.83.
  assert.match(calc.dulcy.find((x) => x.key === 'cost')!.note!, /reply handling 180\.83 \(233 replies × Echo's cost per reply\)/);
  const unk = calcAverages(null, null, 2.5, few);
  assert.equal(unk.find((a) => a.key === 'replyHandling')!.unknown, 'measuring since 11/29/2026: 19 of 20 drafts recorded');
  assert.ok(!unk.some((a) => a.note.includes('RevReply') || (a.key === 'replyHandling' && a.value === 1)), 'the sheet\'s $1 RevReply line is gone');
  const typed = withOverrides(unk, { replyHandling: 0.5 }).find((a) => a.key === 'replyHandling')!;
  assert.deepEqual([typed.source, typed.value, typed.unknown, typed.note], ['changed', 0.5, undefined, 'changed here (was UNKNOWN)']);
});

test('reply cost: every Echo Claude call records its tokens (onUsage), and the 30-day average reads them', { skip }, async () => {
  // A fake Claude: the tokens come from the API's own usage block.
  const srv = http.createServer((req, res) => {
    req.resume(); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], stop_reason: 'end_turn', stop_details: null,
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const claude = createClaude({ apiKey: 'sk-test', model: 'm', baseURL: base, onUsage: (u) => recordEchoUsage(db, 'reply', 1, u) });
    assert.deepEqual(await claude.structured(z.object({ ok: z.boolean() }), ['stable'], '', 'hi', 'low'), { ok: true });
  } finally { srv.close(); }
  const row = (await db.query(`SELECT kind, input_tokens, output_tokens, cache_read_tokens FROM echo_ai_usage WHERE kind='reply'`)).rows[0];
  assert.deepEqual([row.kind, Number(row.input_tokens), Number(row.output_tokens), Number(row.cache_read_tokens)], ['reply', 1200, 300, 5000]);
  assert.deepEqual(usageOf(null), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  for (let i = 0; i < 19; i++) await recordEchoUsage(db, 'reply', 2, { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 0 });
  await recordEchoUsage(db, 'followup', 3, { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 });
  const prices = { input: 5, output: 25, cacheRead: 0.5 };
  const cost = await echoReplyCost(db, prices);
  // 20 × (1200 × 5 + 300 × 25 + 5000 × 0.5) + (1000 × 5 + 100 × 25) = 20 × 16,000 + 7,500 = 327,500 / 1M = $0.3275 ÷ 20.
  assert.equal(cost.samples, 20);
  assert.equal(cost.value, 0.0164);
  assert.match(cost.since, /^\d{4}-\d{2}-\d{2}T/, 'measuring since the table was made (the start row)');
  assert.match((await echoReplyCost(db, {})).unknown, /CLAUDE_PRICE_INPUT_PER_MTOK/, 'no prices in the config: UNKNOWN');
  assert.deepEqual(cfg({}).claudePrices, { input: undefined, output: undefined, cacheRead: undefined, cacheWrite: undefined }, 'no price is built in');
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', CLAUDE_PRICE_INPUT_PER_MTOK: '5', CLAUDE_PRICE_OUTPUT_PER_MTOK: 'abc' } as NodeJS.ProcessEnv).claudePrices.output, undefined);
});

// ---------- 6. signed contract = Won in Close and Sales Data ----------
const opp = (o: Partial<CloseOpportunity> & { id: string }): CloseOpportunity => ({ leadId: 'lead_1', leadName: 'Acme', status: 'Contract Sent', statusType: 'active', value: 2000, valuePeriod: 'monthly', confidence: 50, created: '2026-11-01T00:00:00Z', updated: '2026-11-20T00:00:00Z', won: '', note: '', contactName: '', userName: '', statusId: 'stat_open', pipelineId: 'pipe_1', ...o });
const PIPES: ClosePipeline[] = [{ id: 'pipe_1', name: 'Sales', statuses: [{ id: 'stat_open', label: 'Contract Sent', type: 'active' }, { id: 'stat_won', label: 'Won', type: 'won' }, { id: 'stat_lost', label: 'Lost', type: 'lost' }] }];

test('Close side: one open opportunity → its pipeline\'s Won status; Won already = nothing; never guessed', () => {
  const m = closeWonPlan([opp({ id: 'oppo_1' })], PIPES);
  assert.deepEqual(m.kind === 'mark' && [m.opp.id, m.statusId], ['oppo_1', 'stat_won']);
  assert.equal(closeWonPlan([opp({ id: 'oppo_1', statusType: 'won', status: 'Won' })], PIPES).kind, 'already');
  assert.match((closeWonPlan([opp({ id: 'oppo_1' }), opp({ id: 'oppo_2' })], PIPES) as any).note, /2 open opportunities.*not guessed/);
  assert.equal(closeWonPlan([opp({ id: 'oppo_1' }), opp({ id: 'oppo_2' })], PIPES, 'oppo_2').kind, 'mark', "the contract's own opportunity id settles it");
  assert.match((closeWonPlan([opp({ id: 'oppo_1', statusType: 'lost', status: 'Lost' })], PIPES) as any).note, /No open opportunity/);
  assert.match((closeWonPlan([opp({ id: 'oppo_1', statusType: 'lost', status: 'Lost' })], PIPES, 'oppo_1') as any).note, /Lost.*not changed/);
  const twoWon: ClosePipeline[] = [{ ...PIPES[0], statuses: [...PIPES[0].statuses, { id: 'stat_won2', label: 'Won (annual)', type: 'won' }] }];
  assert.equal((closeWonPlan([opp({ id: 'oppo_1' })], twoWon) as any).statusId, 'stat_won', 'two Won statuses: the one labelled Won');
  assert.equal(closeWonPlan([], PIPES).kind, 'skip');
});

test('Close write: markOpportunityWon sends only the status (PUT opportunity/<id>/ {status_id})', async () => {
  const seen: { method: string; path: string; body: string }[] = [];
  const f = (async (u: string | URL, init?: RequestInit) => {
    seen.push({ method: String(init?.method ?? 'GET'), path: new URL(String(u)).pathname, body: String(init?.body ?? '') });
    return Response.json({ id: 'oppo_1', lead_id: 'lead_1', status_label: 'Won', status_type: 'won', status_id: 'stat_won' });
  }) as typeof fetch;
  const close = createCloseClient('k', f)!;
  const o = await close.markOpportunityWon('oppo_1', 'stat_won');
  assert.equal(o.statusType, 'won');
  assert.deepEqual(seen, [{ method: 'PUT', path: '/api/v1/opportunity/oppo_1/', body: JSON.stringify({ status_id: 'stat_won' }) }]);
  await assert.rejects(() => close.markOpportunityWon('lead_1', 'stat_won'), /not an opportunity id/);
  await assert.rejects(() => close.markOpportunityWon('oppo_1', 'won'), /not a status id/);
  const lost = createCloseClient('k', (async () => Response.json({ id: 'oppo_1', lead_id: 'lead_1', status_label: 'Lost', status_type: 'lost' })) as typeof fetch)!;
  await assert.rejects(() => lost.markOpportunityWon('oppo_1', 'stat_won'), /not Won/);
});

/** A fake Close: one lead per email; writes recorded; opportunity status changes stick. */
function fakeClose(state: { opps: CloseOpportunity[]; leads: Record<string, string[]> }) {
  const writes: string[] = [];
  return {
    writes,
    async leadsByEmail(email: string) { return Object.entries(state.leads).filter(([, es]) => es.includes(email)).map(([id, es]) => ({ id, name: id, emails: es })); },
    async leadDetail(id: string) { return state.leads[id] ? { id, name: id, url: '', contacts: [{ name: 'x', title: '', emails: state.leads[id], phones: [] }], addresses: [], custom: {}, opportunities: state.opps.filter((o) => o.leadId === id) } : null; },
    async leadOpportunities(id: string) { return state.opps.filter((o) => o.leadId === id); },
    async pipelines() { return PIPES; },
    async markOpportunityWon(id: string, statusId: string) {
      writes.push(`${id}→${statusId}`);
      const o = state.opps.find((x) => x.id === id)!; Object.assign(o, { statusType: 'won', status: 'Won', statusId, won: '2026-11-29' });
      return o;
    },
  };
}
const src = (o: Partial<SalesSource>): SalesSource => ({ sales: [], intake: [], contracts: [], feedback: [], ws: [], invoices: [], readAt: '', ...o });
const contract = (id: string, f: Record<string, unknown>) => ({ id, createdTime: '2026-11-20T00:00:00.000Z', fields: { [KF.title]: 'Growth agreement', [KF.status]: 'completed', [KF.done]: '2026-11-28T16:00:00.000Z', [KF.signerEmail]: 'pat@acme.com', [KF.company]: 'Acme', [KF.fee]: 2500, ...f } });
const salesRec = (id: string, f: Record<string, unknown>) => ({ id, createdTime: '', fields: { [SF.opp]: 'Acme - Pat', [SF.company]: 'Acme', [SF.contact]: 'Pat', [SF.email]: 'pat@acme.com', [SF.stage]: 'Contract Sent', [SF.callDate]: '2026-11-10', ...f } });

test('signed contract → Won in Close and in Sales Data in one step; idempotent; dry run writes nothing; never guessed', { skip }, async () => {
  const s = src({ contracts: [contract('recContract000001', { [KF.closeLead]: 'lead_1' }), contract('recContract000002', { [KF.signerEmail]: 'two@beta.com', [KF.company]: 'Beta' }), contract('recContractTest01', { [KF.test]: true, [KF.signerEmail]: 'qa@example.com' })],
    sales: [salesRec('recSalesAcme00001', {}), salesRec('recSalesBeta00001', { [SF.opp]: 'Beta', [SF.company]: 'Beta', [SF.email]: 'two@beta.com' })] });
  const deals = buildDeals(s, { now: Date.parse('2026-11-29T15:00:00Z'), reports: [] });
  const items = signedItems(deals, '2026-11-29');
  assert.deepEqual(items.map((i) => [i.agreementId, i.signedDay, i.closeLead, i.salesRec]).sort(), [['recContract000001', '2026-11-28', 'lead_1', 'recSalesAcme00001'], ['recContract000002', '2026-11-28', '', 'recSalesBeta00001']], 'test contracts never count');
  const state = { opps: [opp({ id: 'oppo_1' }), opp({ id: 'oppo_b1', leadId: 'lead_b' }), opp({ id: 'oppo_b2', leadId: 'lead_b' })], leads: { lead_1: ['pat@acme.com'], lead_b: ['two@beta.com'] } };
  const close = fakeClose(state);
  const salesWrites: [string, Record<string, unknown>][] = [];
  const deps = (live: boolean) => ({
    db, cfg: cfg(), close, items, salesRecs: s.sales as any, live, jobId: 1,
    writeClose: async (o: string, st: string) => { await close.markOpportunityWon(o, st); },
    writeSales: async (id: string, fields: Record<string, unknown>) => { salesWrites.push([id, fields]); },
  });
  const dry = await signedWonSync(deps(false));
  assert.deepEqual([dry.planned, close.writes.length, salesWrites.length], [1, 0, 0], 'dry run: would mark Won, nothing written');
  await db.query(`DELETE FROM hq_signed_won`);
  const r = await signedWonSync(deps(true));
  assert.deepEqual(close.writes, ['oppo_1→stat_won'], 'Acme: its open opportunity is now Won; Beta has 2 open ones: not guessed');
  assert.deepEqual(salesWrites.map(([id]) => id).sort(), ['recSalesAcme00001', 'recSalesBeta00001']);
  const acme = salesWrites.find(([id]) => id === 'recSalesAcme00001')![1];
  assert.deepEqual(acme, { [WON_FIELDS.stage]: 'Won', [WON_FIELDS.closed]: true, [WON_FIELDS.closedDate]: '2026-11-28', [WON_FIELDS.offer]: 2000 }, "Deal Closed Date = the signing day; Close's monthly value for an empty Offer Amount");
  assert.ok(Object.keys(acme).every((k) => (Object.values(WON_FIELDS) as string[]).includes(k)), 'only the Won fields');
  assert.deepEqual([r.done, r.skipped], [1, 1]);
  const rows = (await db.query(`SELECT agreement_id, close_state, sales_state, note FROM hq_signed_won ORDER BY agreement_id`)).rows;
  assert.deepEqual(rows.map((x) => [x.agreement_id, x.close_state, x.sales_state]), [['recContract000001', 'done', 'done'], ['recContract000002', 'skipped', 'done']]);
  assert.match(rows[1].note, /2 open opportunities on the Close lead: not guessed/);
  // Again: nothing is written twice (Acme is done on both sides; Beta's skipped side waits a day).
  const again = await signedWonSync(deps(true));
  assert.deepEqual([close.writes.length, salesWrites.length, again.done], [1, 2, 0]);
  // A Sales Data row already Won and Close already Won: nothing to write.
  const p = salesWonPlan({ salesRec: 'recX', company: 'X', label: 'X', email: '', signedDay: '2026-11-28', monthly: 1 }, [salesRowOf({ id: 'recX', createdTime: '', fields: { [SF.stage]: 'Won', [SF.closed]: true, [SF.closedDate]: '2026-11-01', [SF.offer]: 10 } } as any)]);
  assert.equal(p.kind, 'already');
});

test('catch-up (Mark past deals Won): mismatches either way; on confirm Won is set on the missing side, Close included', { skip }, async () => {
  const hist = (o: Partial<HistoryRow> & { oppId: string; leadId: string }): HistoryRow => ({ leadName: 'Acme', contact: '', created: '2026-01-05T00:00:00Z', status: 'Contract Sent', statusType: 'active', won: '', value: null, valuePeriod: '', emails: [], statuses: [], ...o });
  const history = [
    hist({ oppId: 'oppo_a', leadId: 'lead_a', leadName: 'Acme' }), // Won in Sales Data, open in Close → Close side
    hist({ oppId: 'oppo_s', leadId: 'lead_s', leadName: 'Signco' }), // signed in HQ, neither side Won → both
    hist({ oppId: 'oppo_w', leadId: 'lead_w', leadName: 'Wonco', statusType: 'won', status: 'Won', won: '2025-06-01T00:00:00Z', emails: ['w@wonco.com'] }), // Close Won, row not → Sales Data
    hist({ oppId: 'oppo_l', leadId: 'lead_l', leadName: 'Lostco', statusType: 'lost', status: 'Lost' }), // Won in Sales Data, Lost in Close → listed, not tickable
  ];
  const recs = [
    salesRec('recSalesAcme00001', { [SF.stage]: 'Won', [SF.closed]: true, [SF.closedDate]: '2025-03-01', [SF.offer]: 1000, [SF.email]: 'a@acme.com' }),
    salesRec('recSalesSign00001', { [SF.opp]: 'Signco', [SF.company]: 'Signco', [SF.email]: 's@signco.com' }),
    salesRec('recSalesWon000001', { [SF.opp]: 'Wonco', [SF.company]: 'Wonco', [SF.email]: 'w@wonco.com' }),
    salesRec('recSalesLost00001', { [SF.opp]: 'Lostco', [SF.company]: 'Lostco', [SF.email]: 'l@lostco.com', [SF.stage]: 'Won', [SF.closed]: true, [SF.closedDate]: '2025-01-01', [SF.offer]: 5 }),
  ];
  const deals = [
    { salesRec: 'recSalesAcme00001', name: 'Pat', company: 'Acme', email: 'a@acme.com', closeLead: '', stages: { signed: true }, signedDay: '2025-03-01', money: { monthly: 1000 } },
    { salesRec: 'recSalesSign00001', name: 'Sam', company: 'Signco', email: 's@signco.com', closeLead: 'lead_s', stages: { signed: true }, signedDay: '2025-04-02', money: { monthly: 1500 } },
    { salesRec: 'recSalesLost00001', name: 'Lee', company: 'Lostco', email: 'l@lostco.com', closeLead: '', stages: { signed: true }, signedDay: '2025-01-01', money: { monthly: 5 } },
  ] as any[];
  assert.deepEqual(closeSideOf(deals[0], history, new Set()), { kind: 'mark', oppId: 'oppo_a', leadId: 'lead_a', note: 'Close: "Contract Sent" → Won.' });
  assert.deepEqual(closeSideOf(deals[0], [], new Set()), { kind: 'none' }, 'history not read: the Close side is not guessed');
  const list = wonCandidates(history, recs as any, deals, new Set());
  const by = (k: string) => list.find((c) => c.key === k)!;
  assert.equal(by('recSalesWon000001').side, 'airtable');
  assert.deepEqual([by('recSalesAcme00001').side, by('recSalesAcme00001').closeOpp, by('recSalesAcme00001').changes.length], ['close', 'oppo_a', 0]);
  assert.deepEqual([by('recSalesSign00001').side, by('recSalesSign00001').closeOpp], ['both', 'oppo_s']);
  assert.match(by('blk:recSalesLost00001').blocked, /Lost.*not changed/);
  // Confirm: Close re-checked live, then the missing sides written.
  const state = { opps: [opp({ id: 'oppo_a', leadId: 'lead_a' }), opp({ id: 'oppo_s', leadId: 'lead_s' })], leads: { lead_a: ['a@acme.com'], lead_s: ['s@signco.com'] } };
  const close = fakeClose(state);
  const writes: [string, string, Record<string, unknown>][] = [];
  const at = { async update(t: string, id: string, f: Record<string, unknown>) { writes.push([t, id, f]); } };
  const r = await markWonBulk({ db, cfg: cfg(), at, close, candidates: list, ids: ['recSalesAcme00001', 'recSalesSign00001', 'recSalesWon000001', 'blk:recSalesLost00001'], by: 'Alex', pacing: async () => undefined });
  assert.deepEqual(r.marked.map((m) => m.key).sort(), ['recSalesAcme00001', 'recSalesSign00001', 'recSalesWon000001']);
  assert.deepEqual(r.refused.map((m) => m.recordId), [], 'the blocked key is dropped (not a record id)');
  assert.deepEqual(close.writes.sort(), ['oppo_a→stat_won', 'oppo_s→stat_won']);
  assert.deepEqual(writes.map(([t, id]) => `${t}:${id}`).sort(), [`${SALES_T}:recSalesSign00001`, `${SALES_T}:recSalesWon000001`], 'Acme was Won in Sales Data already: only Close changed');
  // Without Close connected, a Close-side deal is not marked (and says why).
  const none = await markWonBulk({ db, cfg: cfg(), at, close: null, candidates: list, ids: ['recSalesAcme00001'], by: 'Alex', pacing: async () => undefined });
  assert.match(none.failed[0].why, /Close is not connected/);
  // After the marks, both sides match: the catch-up list no longer has them.
  const marked = (await db.query(`SELECT record_id FROM hq_sales_won_marks`)).rows.map((x) => x.record_id);
  const after1 = wonCandidates(history, recs as any, deals, new Set(marked));
  assert.ok(!after1.some((c) => ['recSalesAcme00001', 'recSalesSign00001', 'recSalesWon000001'].includes(c.key) && !c.blocked), JSON.stringify(after1.map((c) => c.key)));
});
