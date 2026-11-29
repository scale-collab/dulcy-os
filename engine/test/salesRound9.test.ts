// HQ round 9, Sales (Cole), Alex's voice memo 2026-11-29:
//   - the pricing calculator rebuilt from the P&L workbook's calculator (no sheet read), worked backwards
//     from ONE input (meetings or new clients a month), live averages where the engine has them;
//   - 3-4 years of sales history from Close (a bounded, paced, resumable engine job) and its numbers per
//     period (meetings booked, show rate, close rate, days to close), UNKNOWN where nothing was read;
//   - bulk Mark Won (owner-confirmed; only the four Won fields of Sales Data, only listed rows);
//   - the call length from the linked calendar (45 min), the setting as an override;
//   - the "Have Cole fix it" bug: the press is remembered on the server (an open task), so a refresh shows it.
// Fake Close, fake Airtable, own Postgres. No real service is called.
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
import { upsertUser, type HqUser } from '../src/hq/auth.js';
import { CALC_DEFAULTS, calcAverages, emailTotalsOf, marginFor, priceCalc, salesTotalsOf, withOverrides, type CalcAverage } from '../src/hq/pricingCalc.js';
import {
  _resetSalesHistoryTables, backfillRun, historyRows, historySide, historyView, historyYears, markWonBulk, outcomeOf, readBackfill, recentDaysToClose, wonCandidates, type HistoryRow,
} from '../src/hq/salesHistory.js';
import { createCloseClient } from '../src/providers/close.js';
import { SALES_T, SF, _resetSalesCache } from '../src/hq/sales.js';
import { WON_FIELDS, ensureWonSync, wonSyncView, _resetWonSyncTable } from '../src/hq/wonSync.js';
import { fixIt, openFixIts } from '../src/hq/fixIt.js';
import { withQueued } from '../src/hq/sales.js';
import { cleanSettings, dulcySlotsReader, slotLength, _resetInsightCaches, type SalesDeps } from '../src/hq/salesInsights.js';
import { STAGES } from '../src/stages/index.js';
import { resolvePeriod } from '../src/hq/salesPeriods.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const TODAY = '2026-11-29';

// ---------- the calculator ----------
const sheetAverages = (o: Partial<Record<keyof typeof CALC_DEFAULTS, number>> = {}): CalcAverage[] =>
  calcAverages(null, null).map((a) => (a.key in o ? { ...a, value: o[a.key as keyof typeof CALC_DEFAULTS]!, unknown: undefined } : a));

test("calculator: the P&L sheet's own numbers come out (7.0875 meetings → 15,750 emails, $394.59 cost, $1,360 a month, $191.89 a meeting)", () => {
  // The sheet's 80% is the show rate (Alex 2026-11-29); its $35.44 reply handling = 236 replies × $0.15.
  const r = priceCalc({ mode: 'meetings', amount: 7.0875, costPerService: 1338, ltvMonths: 12, businessNetRate: 0.6, ownerTakeRate: 0.3 }, sheetAverages({ replyHandling: 0.15 }));
  const v = (xs: { key: string; value: number | null }[], k: string) => xs.find((x) => x.key === k)!.value;
  assert.equal(v(r.funnel, 'emails'), 15750);
  assert.deepEqual([v(r.funnel, 'opened'), v(r.funnel, 'replies'), v(r.funnel, 'interested')], [7875, 236, 35]);
  assert.deepEqual([v(r.volume, 'inboxes'), v(r.volume, 'domains'), v(r.volume, 'perEmail')], [75, 38, 0.0222]);
  assert.deepEqual([v(r.dulcy, 'cost'), v(r.dulcy, 'margin'), v(r.dulcy, 'price'), v(r.dulcy, 'take')], [394.59, 0.7, 1315.31, 920.72]);
  assert.deepEqual([v(r.client, 'pays'), v(r.client, 'perMeeting')], [1360, 191.89]);
  assert.equal(v(r.funnel, 'clients'), 1.7, '7.0875 × 80% × 30% = 1.70: one decimal, never rounded to whole clients (Alex 2026-11-29)');
  assert.deepEqual([v(r.client, 'revenue'), v(r.client, 'ltv'), v(r.client, 'net'), v(r.client, 'businessNet'), v(r.client, 'ownerTake')], [2274.6, 27295.2, 914.6, 548.76, 274.38]);
  assert.equal(v(r.client, 'roi'), 1.6725);
  assert.equal(r.problem, '');
});

test('calculator: worked backwards from meetings or from new clients; the show rate is always applied; margin tiers by volume', () => {
  const avgs = calcAverages(null, null);
  const m = priceCalc({ mode: 'meetings', amount: 10 }, avgs);
  const emails = m.funnel.find((x) => x.key === 'emails')!.value!;
  assert.equal(emails, Math.round(10 / (0.5 * 0.03 * 0.15 * 0.2)), 'emails = meetings ÷ (open × reply × interested × booked)');
  assert.equal(m.funnel.find((x) => x.key === 'shows')!.value, 8, '80% show');
  assert.equal(m.funnel.find((x) => x.key === 'clients')!.value, 2.4, '10 × 0.8 × 0.3 = 2.4 (one decimal)');
  assert.equal(m.funnel.some((x) => x.key === 'qualified'), false, 'no separate qualified step');
  // Alex's example: 7 meetings × 80% show × 30% close = 1.7 new clients (was rounded down to 1).
  const seven = priceCalc({ mode: 'meetings', amount: 7 }, avgs);
  assert.equal(seven.funnel.find((x) => x.key === 'clients')!.value, 1.7);
  assert.equal(seven.funnel.find((x) => x.key === 'shows')!.value, 5.6, 'the 80% show rate stays applied');
  assert.equal(priceCalc({ mode: 'meetings', amount: 5 }, avgs).funnel.find((x) => x.key === 'clients')!.value, 1.2, '5 × 0.24 = 1.2, not 1');
  const c = priceCalc({ mode: 'clients', amount: 3 }, avgs);
  const meetings = c.funnel.find((x) => x.key === 'meetings')!.value!;
  assert.equal(meetings, 12.5, 'meetings = clients ÷ (show × close)');
  assert.equal(c.funnel.find((x) => x.key === 'clients')!.value, 3, 'clients is the input: not rounded');
  assert.equal(c.funnel.find((x) => x.key === 'emails')!.value, Math.round(3 / (0.8 * 0.3) / (0.5 * 0.03 * 0.15 * 0.2)));
  // Reply handling is UNKNOWN until measured: left out of the cost, and the cost line says so (never a made-up price).
  assert.match(m.dulcy.find((x) => x.key === 'cost')!.note!, /reply handling UNKNOWN \(Echo's AI cost per reply is not measured yet\), not in this cost/);
  assert.deepEqual([50_000, 50_001, 100_001, 200_001, 300_001, 500_001].map(marginFor), [0.7, 0.6, 0.55, 0.5, 0.4, 0.35]);
  const zero = priceCalc({ mode: 'clients', amount: 2 }, sheetAverages({ closeRate: 0 }));
  assert.match(zero.problem, /0%/);
  assert.equal(priceCalc({ mode: 'meetings', amount: -5 }, avgs).inputs.amount, 7, 'a bad input falls back to the default');
});

test("calculator averages: the engine's own numbers when it has enough (live), else the sheet's (default); the owner's change wins", () => {
  const none = calcAverages(null, null);
  assert.ok(none.every((a) => a.source === 'default'));
  assert.equal(none.find((a) => a.key === 'openRate')!.note, 'default: opens are not tracked on Dulcy campaigns');
  const email = emailTotalsOf([{ sent: 20_000, replies: 200, interested: 40, booked: 10 }, { sent: 5_000, replies: 60, interested: 9, booked: 1, test: true }, { sent: 0, replies: 0, interested: 0, booked: 0 }]);
  assert.deepEqual(email, { sent: 20_000, replies: 200, interested: 40, booked: 10, campaigns: 1 }, 'tests and campaigns that never sent are left out');
  const deals = [
    ...Array.from({ length: 8 }, (_, i) => ({ salesRec: `recA${i}`, callDate: '2026-10-0' + (i + 1), airtableStage: 'Call Done', stages: { showed: i < 6, qualified: i < 5, signed: i < 2 } })),
    { salesRec: 'recC', callDate: '2026-10-10', airtableStage: 'Canceled', stages: { showed: false, qualified: false, signed: false } },
    { salesRec: 'recF', callDate: '2026-12-10', airtableStage: 'Audit Call Scheduled', stages: { showed: false, qualified: false, signed: false } },
  ] as any[];
  const sales = salesTotalsOf(deals, TODAY);
  assert.deepEqual(sales, { pastCalls: 8, showed: 6, qualified: 5, signed: 2, days: 365 }, 'canceled and future calls left out');
  const live = calcAverages(email, sales, 2.5);
  const get = (k: string) => live.find((a) => a.key === k)!;
  assert.deepEqual([get('replyRate').source, get('replyRate').value], ['live', 0.02], '1% of sent, shown per opened email (÷ the 50% open default)');
  assert.deepEqual([get('interestedRate').value, get('bookedRate').value], [0.2, 0.25]);
  assert.deepEqual([get('showRate').value, get('closeRate').value], [0.75, 2 / 6], 'close rate = signed of shows');
  assert.equal(live.some((a) => (a.key as string) === 'qualifiedRate'), false);
  assert.deepEqual([get('inboxPrice').source, get('inboxPrice').value], ['live', 2.5], "Dulcy's Cheap Inboxes price (RULES)");
  assert.equal(get('openRate').source, 'default');
  const thin = calcAverages({ sent: 900, replies: 3, interested: 1, booked: 0, campaigns: 1 }, { pastCalls: 2, showed: 2, qualified: 1, signed: 1, days: 365 });
  assert.ok(thin.every((a) => a.source === 'default'), 'too little data: the defaults');
  const changed = withOverrides(live, { showRate: 0.5, closeRate: 7, nope: 1 });
  assert.deepEqual([changed.find((a) => a.key === 'showRate')!.source, changed.find((a) => a.key === 'showRate')!.value], ['changed', 0.5]);
  assert.equal(changed.find((a) => a.key === 'closeRate')!.value, 2 / 6, 'a rate over 100% is refused');
  const text = JSON.stringify(priceCalc({}, live));
  assert.doesNotMatch(text, /P&L sheet|P\/L sheet|LTD Growth|Growth Plan/i, 'no sheet wording, no old plan labels');
});

// ---------- history: pure ----------
const hrow = (o: Partial<HistoryRow> & { oppId: string; created: string }): HistoryRow => ({ leadId: `lead_${o.oppId}`, leadName: o.oppId, contact: '', status: 'Audit Call Scheduled', statusType: 'active', won: '', value: null, valuePeriod: '', emails: [], statuses: [], ...o });

test('history: outcome from every status the opportunity was in; periods, show and close rate, days to close; marks count as won', () => {
  assert.equal(outcomeOf([{ label: 'Audit Call Scheduled', type: 'active' }, { label: 'Call Done', type: 'active' }, { label: 'Lost', type: 'lost' }]), 'showed');
  assert.equal(outcomeOf([{ label: 'No Show', type: 'active' }, { label: 'Lost', type: 'lost' }]), 'no_show');
  assert.equal(outcomeOf([{ label: 'No Show', type: 'active' }, { label: 'Follow Up Call', type: 'active' }]), 'showed', 'rebooked and held: showed');
  assert.equal(outcomeOf([{ label: 'Canceled', type: 'active' }]), 'canceled');
  assert.equal(outcomeOf([{ label: 'Audit Call Scheduled', type: 'active' }, { label: 'Lost', type: 'lost' }]), 'none');
  const rows = [
    hrow({ oppId: 'a', created: '2025-02-01T15:00:00Z', status: 'Won', statusType: 'won', won: '2025-02-21', statuses: [{ label: 'Call Done', type: 'active' }] }),
    hrow({ oppId: 'b', created: '2025-03-01T15:00:00Z', status: 'Lost', statusType: 'lost', statuses: [{ label: 'No Show', type: 'active' }] }),
    hrow({ oppId: 'c', created: '2025-05-01T15:00:00Z', status: 'Lost', statusType: 'lost', statuses: [{ label: 'Call Done', type: 'active' }] }),
    hrow({ oppId: 'd', created: '2025-12-20T15:00:00Z', status: 'Won', statusType: 'won', won: '2026-01-19' }),
    hrow({ oppId: 'e', created: '2026-02-01T15:00:00Z', status: 'Canceled' }),
    hrow({ oppId: 'f', created: '2026-03-01T15:00:00Z', status: 'Contract Sent', statuses: [{ label: 'Call Done', type: 'active' }] }),
  ];
  const y25 = historySide(rows, { from: '2025-01-01', to: '2025-12-31', label: '2025' });
  assert.deepEqual([y25.booked, y25.showed, y25.noShow, y25.canceled, y25.noOutcome, y25.won], [4, 3, 1, 0, 0, 2]);
  assert.deepEqual([y25.showRate.pct, y25.closeRate.pct], [75, 66.7], '3 of 4 with an outcome showed; 2 of 3 shows won');
  assert.deepEqual([y25.wonInPeriod, y25.daysToClose.median], [1, 20], 'by the won day: only a (d was won in 2026)');
  const y26 = historySide(rows, { from: '2026-01-01', to: TODAY, label: '2026' });
  assert.deepEqual([y26.booked, y26.canceled, y26.wonInPeriod, y26.daysToClose.median, y26.showRate.of], [2, 1, 1, 30, 1]);
  const marked = historySide(rows, { from: '2026-01-01', to: TODAY, label: '' }, new Map([['f', '2026-03-11']]));
  assert.deepEqual([marked.won, marked.wonInPeriod, marked.daysToClose.median], [1, 2, 20], 'a deal the owner marked Won counts as won (median of 30 and 10)');
  assert.deepEqual(historyYears(rows, TODAY).map((x) => [x.label, x.booked]), [['2025', 4], ['2026 so far', 2]]);
  assert.equal(recentDaysToClose(rows, TODAY).median, 30, 'last 365 days: d only');
  const q = resolvePeriod('custom', TODAY, '2023-01-01', '2026-11-29');
  assert.ok(!('error' in q), 'a custom range can cover 4 years');
  assert.match(String((resolvePeriod('custom', TODAY, '2021-01-01', '2026-11-29') as any).error), /4 years/);
});

// ---------- DB: backfill, bulk Mark Won, fix-it, routes ----------
let db: Db; let server: http.Server; let port = 0; let webDir = '';
const deps: SalesDeps = {};
let closeCalls: string[] = [];
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let writes: unknown[][] = [];
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: '2026-01-01T00:00:00.000Z' })); },
  async get() { return null; },
  async create(...a: unknown[]) { writes.push(['create', ...a]); return 'recNEW00000000001'; },
  async update(...a: unknown[]) { writes.push(['update', ...a]); },
};
const OPPS = Array.from({ length: 7 }, (_, i) => ({
  id: `oppo_${i}`, lead_id: `lead_${i}`, lead_name: i === 0 ? 'Protek CNC' : `Lead ${i}`, contact_name: `Person ${i}`,
  date_created: new Date(Date.parse('2023-06-01T15:00:00Z') + i * 120 * 86_400_000).toISOString(), date_updated: '2026-11-01T00:00:00Z',
  status_label: i % 3 === 0 ? 'Won' : 'Lost', status_type: i % 3 === 0 ? 'won' : 'lost', date_won: i % 3 === 0 ? new Date(Date.parse('2023-06-01T15:00:00Z') + (i * 120 + 14) * 86_400_000).toISOString() : '',
  value: 200000, value_period: 'monthly',
}));
const CHANGES = OPPS.flatMap((o, i) => [
  { id: `acti_${i}a`, opportunity_id: o.id, lead_id: o.lead_id, date_created: o.date_created, old_status_label: 'Audit Call Scheduled', new_status_label: i === 1 ? 'No Show' : 'Call Done', old_status_type: 'active', new_status_type: 'active' },
]);
function fakeClose(calls: string[]) {
  return (async (u: string | URL) => {
    const x = new URL(String(u)); calls.push(`${x.pathname}?${x.searchParams.get('_skip') ?? ''}`);
    const skipN = Number(x.searchParams.get('_skip') ?? 0), lim = Number(x.searchParams.get('_limit') ?? 100);
    if (x.pathname.endsWith('/activity/status_change/opportunity/')) { const xs = CHANGES.slice(skipN, skipN + lim); return Response.json({ data: xs, has_more: skipN + lim < CHANGES.length }); }
    if (x.pathname.endsWith('/opportunity/')) { const xs = OPPS.slice(skipN, skipN + lim); return Response.json({ data: xs, has_more: skipN + lim < OPPS.length }); }
    const m = /\/lead\/(lead_\d+)\/$/.exec(x.pathname);
    if (m) return Response.json({ id: m[1], display_name: m[1] === 'lead_0' ? 'Protek CNC' : m[1], contacts: [{ name: 'Nick', emails: [{ email: m[1] === 'lead_0' ? 'nick@protekcnc.com' : `${m[1]}@x.com` }] }] });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, closeApiKey: 'k' };
}
function call(p: string, cookie?: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...(method !== 'GET' ? { origin: `https://127.0.0.1:${port}`, 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let b: any = null; try { b = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode ?? 0, body: b, text }); });
    });
    req.on('error', reject); if (method !== 'GET') req.write(JSON.stringify(body ?? {})); req.end();
  });
}
function login(email: string, password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, origin: `https://127.0.0.1:${port}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? ''));
    });
    req.on('error', reject); req.write(JSON.stringify({ email, password })); req.end();
  });
}
before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqr9-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir, sales: deps });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  closeCalls = []; writes = []; tables = {}; _resetSalesCache(); _resetInsightCaches();
  deps.close = createCloseClient('k', fakeClose(closeCalls)); deps.calendar = undefined; deps.xero = undefined;
  if (skip) return;
  await db.query('DROP TABLE IF EXISTS hq_sales_history, hq_sales_history_changes, hq_sales_won_marks, hq_sales_history_state, hq_won_sync');
  _resetSalesHistoryTables(); _resetWonSyncTable();
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_agent_tasks RESTART IDENTITY CASCADE');
  await db.query(`DELETE FROM jobs WHERE kind='sales.history'`);
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
});

test('backfill: paged and paced, resumes from its cursor across runs, stores opportunities, status changes and won leads\' emails; reads Close only', { skip }, async () => {
  const close = createCloseClient('k', fakeClose(closeCalls))!;
  const paced: number[] = [];
  const small = { pageSize: 3, pagesPerRun: 3, maxRuns: 10 };
  const run1 = await backfillRun({ db, close, now: Date.parse(`${TODAY}T15:00:00Z`), pacing: async (ms) => { paced.push(ms); }, limits: small });
  assert.deepEqual([run1.status, run1.phase, run1.opps, run1.runs], ['partial', 'changes', 7, 1], '3 pages a run: 7 opportunities (3 + 3 + 1), then stop');
  assert.equal(run1.from, '2022-11-29', '4 years back');
  assert.equal(paced.length, 2, 'a pause between pages');
  const run2 = await backfillRun({ db, close, now: Date.parse(`${TODAY}T15:00:00Z`), pacing: async () => undefined, limits: small });
  assert.deepEqual([run2.status, run2.phase, run2.changes], ['partial', 'leads', 7], 'the next run starts where the first stopped');
  let s = run2;
  for (let i = 0; i < 3 && s.status !== 'done'; i++) s = await backfillRun({ db, close, pacing: async () => undefined, limits: small });
  assert.equal(s.status, 'done');
  assert.ok(closeCalls.every((c) => !/PUT|POST/.test(c)));
  const rows = await historyRows(db);
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.find((r) => r.oppId === 'oppo_0')!.emails, ['nick@protekcnc.com'], "won leads' contact emails, for matching");
  assert.deepEqual(rows.find((r) => r.oppId === 'oppo_1')!.statuses.map((x) => x.label), ['Audit Call Scheduled', 'No Show']);
  const again = await backfillRun({ db, close, pacing: async () => undefined, limits: { pageSize: 100, pagesPerRun: 40 } });
  assert.equal((await historyRows(db)).length, 7, 'reading again never doubles a row');
  assert.equal(again.status, 'done');
  // The view: real numbers per year; Calendly UNKNOWN; Airtable's booked count beside it.
  const pick = resolvePeriod('year', TODAY) as any;
  const v = await historyView(db, pick, [{ salesRec: 'recX', callDate: '2026-03-01' }], true, TODAY);
  assert.deepEqual([v.source.close, v.source.calendly], ['read', 'UNKNOWN']);
  assert.deepEqual(v.years.map((y) => y.label), ['2023', '2024', '2025']);
  assert.equal(v.airtableBooked?.now, 1);
  const empty = await historyView(db, pick, [], false, TODAY);
  assert.match(empty.text, /not connected/);
});

test('bulk Mark Won: Close-won and signed deals not Won in Sales Data; only listed rows, only the Won fields, owner-confirmed', { skip }, async () => {
  const close = createCloseClient('k', fakeClose(closeCalls))!;
  await backfillRun({ db, close, pacing: async () => undefined });
  const recs = [
    { id: 'recProtek00000001', fields: { [SF.opp]: 'Protek CNC - Nick', [SF.company]: 'Protek CNC', [SF.email]: 'nick@protekcnc.com', [SF.stage]: 'Contract Sent' } },
    { id: 'recSigned00000001', fields: { [SF.opp]: 'Signed Co', [SF.company]: 'Signed Co', [SF.email]: 's@signed.co', [SF.stage]: 'Contract Sent' } },
    { id: 'recWonAlready0001', fields: { [SF.opp]: 'Done', [SF.company]: 'Done', [SF.email]: 'lead_3@x.com', [SF.stage]: 'Won', [SF.closed]: true, [SF.closedDate]: '2024-10-01', [SF.offer]: 1000 } },
  ];
  const deals = [{ salesRec: 'recSigned00000001', name: 'Sam', company: 'Signed Co', stages: { signed: true }, signedDay: '2024-05-02', money: { monthly: 1500 } }] as any[];
  const list = wonCandidates(await historyRows(db), recs as any, deals, new Set());
  const ids = list.filter((c) => !c.blocked).map((c) => c.recordId);
  assert.deepEqual(ids, ['recProtek00000001', 'recSigned00000001'], 'already Won is not listed');
  assert.ok(list.some((c) => c.blocked && c.oppId === 'oppo_6'), 'a Close win with no Sales Data row is listed but cannot be ticked (Cole fixes the row first)');
  const r = await markWonBulk({ db, cfg: cfg(), at, candidates: list, ids: [...ids, 'recWonAlready0001', 'not-a-record'], by: 'Alex', pacing: async () => undefined });
  assert.deepEqual(r.marked.map((m) => m.recordId), ['recProtek00000001', 'recSigned00000001']);
  assert.deepEqual(r.refused.map((m) => m.recordId), ['recWonAlready0001'], 'a row that is not on the list is refused; junk ids are dropped');
  const allowed = new Set(Object.values(WON_FIELDS));
  for (const w of writes) {
    assert.equal(w[0], 'update'); assert.equal(w[1], SALES_T);
    assert.ok(Object.keys(w[3] as object).every((k) => allowed.has(k as any)), 'only Stage, Deal Closed?, Deal Closed Date, Offer Amount');
  }
  assert.deepEqual(writes.find((w) => w[2] === 'recSigned00000001')![3], { [WON_FIELDS.stage]: 'Won', [WON_FIELDS.closed]: true, [WON_FIELDS.closedDate]: '2024-05-02', [WON_FIELDS.offer]: 1500 });
  const again = wonCandidates(await historyRows(db), recs as any, deals, new Set(['recProtek00000001', 'recSigned00000001']));
  assert.ok(!again.some((c) => c.recordId === 'recSigned00000001'), 'marked rows leave the list');
});

test('fix-it bug: "Have Cole fix it" on a won-in-Close card stays pressed after a refresh (open task on the server); done = the button again', { skip }, async () => {
  await ensureWonSync(db);
  await db.query(`INSERT INTO hq_won_sync (opp_id, lead_id, lead_name, won_date, status, note) VALUES ('oppo_a','lead_a','Acme','2026-11-01','no_match','No row'), ('oppo_b','lead_b','Beta','2026-11-02','ambiguous','Two rows')`);
  const c = { ...cfg(), dryRun: true, liveStages: [] as string[] };
  const before1 = await wonSyncView(db, c, '2026-11');
  assert.deepEqual(before1!.skipped.map((x) => x.fix.queued), [false, false]);
  const alex: HqUser = { id: 1, email: 'alex@dulcy.io', role: 'owner', name: 'Alex' } as HqUser;
  const t = before1!.skipped.find((x) => x.leadName === 'Beta')!.fix;
  const r = await fixIt(db, alex, { agent: t.agent, title: t.title, detail: t.detail });
  assert.equal(r.status, 200);
  const after1 = await wonSyncView(db, c, '2026-11');
  assert.deepEqual(after1!.skipped.map((x) => [x.leadName, x.fix.queued]), [['Beta', true], ['Acme', false]], 'the refreshed view says Beta is on Cole\'s list');
  await db.query(`UPDATE hq_agent_tasks SET status='done', done_at=now() WHERE id=$1`, [r.task!.id]);
  assert.equal((await wonSyncView(db, c, '2026-11'))!.skipped.find((x) => x.leadName === 'Beta')!.fix.queued, false, 'done: the button shows again (pressing reopens it)');
  // The same for the Sales "Data to fix" notes.
  const notes = [{ problem: 'P', data: 'D', fix: 'Riley: fix it', why: 'W', owner: 'Riley' as const, actions: [{ agent: 'Riley' as const, title: 'Sales data: P', detail: 'x' }] }];
  assert.equal((await withQueued(db, notes))[0].actions![0].queued, false);
  await fixIt(db, alex, { agent: 'Riley', title: 'Sales data: P', detail: 'x' });
  assert.equal((await withQueued(db, notes))[0].actions![0].queued, true);
  assert.equal((await openFixIts(db, [{ agent: 'nobody', title: 'x' }])).size, 0);
});

test('call length: from the linked calendar (45 min), the setting overrides; an old saved 30 is not an override', async () => {
  assert.deepEqual(slotLength({ slotMinutes: null }, 45), { minutes: 45, source: 'calendar', calendarMinutes: 45, text: "45 min (from the calendar's meeting type)" });
  assert.equal(slotLength({ slotMinutes: 60 }, 45).source, 'setting');
  assert.match(slotLength({ slotMinutes: 60 }, 45).text, /the calendar says 45/);
  assert.deepEqual([slotLength({ slotMinutes: null }, null).minutes, slotLength({ slotMinutes: null }, null).source], [30, 'default']);
  assert.equal(cleanSettings({ calendars: 1, slotMinutes: 30 }).slotMinutes, null, 'saved before round 9 (the old default)');
  assert.equal(cleanSettings({ calendars: 1, slotMinutes: 30, v: 2 }).slotMinutes, 30, 'typed by the owner in round 9');
  assert.equal(cleanSettings({ slotMinutes: 45 }).slotMinutes, 45);
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    return Response.json({ collection: [{ start_time: b.start, status: 'available' }], connection: { timezone: 'America/New_York', eventMinutes: 45 } });
  }) as unknown as typeof fetch;
  _resetInsightCaches();
  const read = dulcySlotsReader({ calendarUrl: 'https://cal.test', calendarReaderToken: 't'.repeat(40) }, fetchImpl)!;
  assert.equal((await read())!.eventMinutes, 45, "the calendar service's meeting length is kept");
});

test('routes: history and bulk Mark Won are owner only; POST history queues ONE bounded job (never on page load)', { skip }, async () => {
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
  const josh = await login('josh@dulcy.io', 'josh long password 1');
  for (const [m, p] of [['GET', '/hq/api/sales/history'], ['POST', '/hq/api/sales/history'], ['GET', '/hq/api/sales/won-bulk'], ['POST', '/hq/api/sales/won-bulk']] as const) {
    assert.equal((await call(p, josh, m, {})).status, 403, `${m} ${p}`);
  }
  const alex = await login('alex@dulcy.io', PW);
  const g = await call('/hq/api/sales/history?period=year', alex);
  assert.equal(g.status, 200, g.text);
  assert.deepEqual([g.body.state.status, g.body.now, g.body.source.calendly], ['never', null, 'UNKNOWN'], 'nothing read yet: no invented numbers');
  assert.equal(closeCalls.length, 0, 'opening the page never reads Close');
  const q = await call('/hq/api/sales/history', alex, 'POST', {});
  assert.equal(q.status, 200, q.text);
  assert.equal(q.body.queued, true);
  const q2 = await call('/hq/api/sales/history', alex, 'POST', {});
  assert.equal(q2.body.queued, false, 'one at a time');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='sales.history'`)).rows[0].n, 1);
  assert.ok(STAGES['sales.history'], 'the engine stage exists');
  assert.equal((await readBackfill(db)).status, 'never', 'queued, not run inline');
  const w = await call('/hq/api/sales/won-bulk', alex);
  assert.equal(w.status, 200, w.text);
  assert.ok(!JSON.stringify(w.body).includes('"fields"'), 'the field ids to write stay on the server');
  assert.equal((await call('/hq/api/sales/won-bulk', alex, 'POST', { ids: ['recProtek00000001'] })).status, 400, 'needs confirm');
  const pr = await call('/hq/api/sales/pricing', alex, 'POST', { inputs: { mode: 'clients', amount: 2 }, averages: { showRate: 0.5 } });
  assert.equal(pr.status, 200, pr.text);
  assert.equal(pr.body.averages.find((a: any) => a.key === 'showRate').source, 'changed');
});
