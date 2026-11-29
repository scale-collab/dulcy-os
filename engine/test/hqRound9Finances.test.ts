// HQ round 9 (Alex voice memo, 2026-11-29), Finances: no M / C / P marks on the expense lines, editing
// still saves and every figure follows at once (totals, biggest costs, the split), and the monthly
// costs split into client operations, business operations, personal and all combined, for every month
// HQ kept. Every figure is made up; the sheet is an in-memory grid that keeps its SUM ranges the way
// Google Sheets does.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import {
  biggestCosts, checkExpense, cleanName, costGroupOf, financesView, labelFor, money, monthlySplit, monthRecord, parsePnlSheet, prevMonth,
  viewLine, writeExpense, _resetFinanceCache, type Finance, type MonthRecord, type SheetsWriter,
} from '../src/hq/finance.js';
import { keepMonth, keptMonths, monthOf } from '../src/hq/financeMonths.js';
import { _resetClientsCache } from '../src/hq/clients.js';

// The real tab's shape: the Home block (personal), then the company block down to TOTAL MONTHLY, then
// the sheet's own split rows (which HQ no longer shows).
function grid(): string[][] {
  return [
    ['Home', 'Rent', '$1,000.00'],
    ['', 'Taxes', '$200.00'],
    ['', 'HOA', '', '50'],
    ['', 'Loan', '$100.00'],
    ['', '', '$1,300.00'],
    [],
    ['', 'Card A', '$1,300.00'],
    [],
    [],
    ['1', 'Payroll (P) ', '$400.00'],
    [],
    ['2', 'Xero (M)', '$32.50'],
    ['', 'Opus Clip (O) Paid Annual*', '$20.00'],
    ['', 'Framer ($600/yr) (8/30) (M)', '$50.00'],
    ['', 'Email Bison (C)', '$300.00'],
    ['', 'Label only'],
    ['', 'DiscoLike (C)', '$799.00'],
    [],
    ['', 'TOTAL MONTHLY', '$1,601.50'],
    ['', 'Client Operations', '$1,099.00'],
    ['', 'Business Operations', '$502.50'],
    [],
  ];
}
function fakeSheet() {
  const rows = grid();
  const sums = [{ total: 4, from: 0, to: 3 }, { total: 18, from: 9, to: 17 }]; // C5 = SUM(C1:C4), C19 = SUM(C10:C18)
  const log: string[] = [];
  const fmt = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const recompute = () => { for (const s of sums) { const r = rows[s.total] ?? (rows[s.total] = []); r[2] = fmt(rows.slice(s.from, s.to + 1).reduce((a, x) => a + (money(x?.[2]) ?? 0), 0)); } };
  const w: SheetsWriter & { rows: string[][]; log: string[] } = {
    rows, log,
    async tab() { recompute(); return rows.map((r) => [...(r ?? [])]); },
    async meta() { return { sheets: [{ properties: { sheetId: 7, title: 'goal' } }] }; },
    async batchUpdate(_id, requests: any[]) {
      for (const q of requests) {
        const i = q.insertDimension.range.startIndex as number;
        log.push(`insert ${i}`);
        rows.splice(i, 0, []);
        for (const s of sums) { if (i <= s.total) s.total++; if (i > s.from && i <= s.to) s.to++; else if (i <= s.from) { s.from++; s.to++; } }
      }
    },
    async writeRanges(_id, data) {
      for (const d of data) {
        log.push(`${d.range}=${JSON.stringify(d.values)}`);
        const m = /!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(d.range)!;
        const r = Number(m[2]) - 1; const c0 = m[1].charCodeAt(0) - 65;
        rows[r] = rows[r] ?? [];
        d.values[0].forEach((v, k) => { rows[r][c0 + k] = typeof v === 'number' ? fmt(v) : String(v); });
      }
    },
  };
  return w;
}
const finOf = async (s: { tab: SheetsWriter['tab'] }): Promise<Finance> => ({ sheet: parsePnlSheet(await s.tab('x', 'goal')), xero: null, errors: [], readAt: '2026-11-29T15:00:00Z' });
const OCT: MonthRecord = {
  month: '2026-10', client: 1049, business: 452.5, personal: 1250, all: 2751.5,
  lines: [{ name: 'DiscoLike', group: 'client', amount: 799 }, { name: 'Payroll', group: 'business', amount: 400 }, { name: 'Email Bison', group: 'client', amount: 250 }, { name: 'Xero', group: 'business', amount: 32.5 }, { name: 'Framer ($600/yr) (8/30)', group: 'business', amount: 20 }, { name: 'Rent', group: 'personal', amount: 1000 }],
};

// ---------- the marks ----------
test('the old marks are gone from every name; (C) still says client operations, the rest is business', () => {
  assert.deepEqual(['Payroll (P) ', 'Xero (M)', 'Opus Clip (O) Paid Annual*', 'Framer ($600/yr) (8/30) (M)', 'DiscoLike (C)', 'Apple Music (Paid Annual*)', 'Claude'].map(cleanName),
    ['Payroll', 'Xero', 'Opus Clip Paid Annual*', 'Framer ($600/yr) (8/30)', 'DiscoLike', 'Apple Music (Paid Annual*)', 'Claude']);
  assert.deepEqual(['DiscoLike (C)', 'Xero (M)', 'Payroll (P)', 'Claude'].map((n) => costGroupOf(n, 'company')), ['client', 'business', 'business', 'business']);
  assert.equal(costGroupOf('Rent (C)', 'personal'), 'personal');
  const v = financesView({ sheet: parsePnlSheet(grid()), xero: null, errors: [], readAt: '2026-11-29T15:00:00Z' }, 0, { month: '2026-11' });
  const text = JSON.stringify([v.companyExpenses, v.personal.expenses, v.biggest, v.monthly]);
  for (const mark of ['(M)', '(C)', '(P)', '(O)']) assert.ok(!text.includes(mark), `${mark} never reaches the page`);
  assert.ok(!('parts' in (v.companyExpenses as object)), "the sheet's own split rows are not sent");
  assert.deepEqual(v.companyExpenses!.lines.map((l) => [l.name, l.group]), [['Payroll', 'business'], ['Xero', 'business'], ['Opus Clip Paid Annual*', 'business'], ['Framer ($600/yr) (8/30)', 'business'], ['Email Bison', 'client'], ['DiscoLike', 'client']]);
  assert.ok(!/P\/L sheet|the sheet/i.test(JSON.stringify([v.sources, v.edit.note, v.both])), 'no sheet wording on the page');
});

test('what HQ writes for a name: unchanged = the label as it is; renamed = old marks kept; a group change sets (C) or nothing', () => {
  const co = (name: string, group?: 'client' | 'business') => ({ block: 'company' as const, name, ...(group ? { group } : {}) });
  assert.equal(labelFor(co('Xero'), 'Xero (M)'), 'Xero (M)', 'a money-only edit touches nothing else');
  assert.equal(labelFor(co('Xero Books'), 'Xero (M)'), 'Xero Books (M)');
  assert.equal(labelFor(co('Xero', 'client'), 'Xero (M)'), 'Xero (C)');
  assert.equal(labelFor(co('DiscoLike', 'business'), 'DiscoLike (C)'), 'DiscoLike');
  assert.equal(labelFor(co('Slack'), null), 'Slack', 'a new line is business by default, no mark');
  assert.equal(labelFor(co('Clay', 'client'), null), 'Clay (C)');
  assert.equal(labelFor({ block: 'personal', name: 'Gym' }, null), 'Gym');
  assert.deepEqual(checkExpense({ block: 'company', name: 'Clay (M)', amount: 5, group: 'client' }), { block: 'company', row: null, expectName: '', name: 'Clay', amount: 5, group: 'client' });
  assert.ok(!('group' in checkExpense({ block: 'personal', name: 'Gym', amount: 5, group: 'client' })), 'personal lines have no group');
});

// ---------- the split and the biggest costs ----------
test('monthly split: client operations, business operations, personal, all combined; a list not read is UNKNOWN', () => {
  const s = parsePnlSheet(grid());
  assert.deepEqual(monthlySplit(s.company, s.personal), { client: 1099, business: 502.5, personal: 1300, all: 2901.5 });
  assert.deepEqual(monthlySplit(null, s.personal), { client: null, business: null, personal: 1300, all: null });
  assert.deepEqual(monthlySplit(s.company, null), { client: 1099, business: 502.5, personal: null, all: null });
  assert.equal(monthRecord(null, '2026-11'), null, 'nothing read = nothing kept');
  const rec = monthRecord(s, '2026-11')!;
  assert.deepEqual([rec.all, rec.lines.length, rec.lines.some((l) => /\((M|C|P|O)\)/.test(l.name))], [2901.5, 9, false], 'HOA (coming up) is not counted');
  assert.equal(prevMonth('2026-11'), '2026-10'); assert.equal(prevMonth('2027-01'), '2026-12');
});

test('biggest costs: largest recurring company costs, with the change from last month; no record of last month = UNKNOWN', () => {
  const lines = parsePnlSheet(grid()).company!.lines.map((l) => viewLine(l, 'company'));
  const b = biggestCosts(lines, OCT, 4);
  assert.deepEqual(b.map((x) => [x.name, x.amount, x.last, x.change, x.isNew]), [['DiscoLike', 799, 799, 0, false], ['Payroll', 400, 400, 0, false], ['Email Bison', 300, 250, 50, false], ['Framer ($600/yr) (8/30)', 50, 20, 30, false]]);
  assert.deepEqual(biggestCosts(lines, OCT).find((x) => x.name === 'Opus Clip Paid Annual*'), { name: 'Opus Clip Paid Annual*', group: 'business', amount: 20, last: 0, change: 20, isNew: true });
  assert.ok(biggestCosts(lines, null).every((x) => x.last === null && x.change === null), 'never guessed');
  const v = financesView({ sheet: parsePnlSheet(grid()), xero: null, errors: [], readAt: '' }, 0, { month: '2026-11', history: [OCT, { ...OCT, month: '2026-11' }, { ...OCT, month: '2026-09', client: 1000 }] });
  assert.deepEqual(v.monthly.months.map((m) => [m.month, m.live, m.client, m.all]), [['2026-11', true, 1099, 2901.5], ['2026-10', false, 1049, 2751.5], ['2026-09', false, 1000, 2751.5]], 'this month is always the live lists; earlier months as kept, newest first');
  assert.deepEqual([v.monthly.since, v.biggest.lastMonth, v.biggest.lastKnown], ['2026-09', '2026-10', true]);
  const first = financesView({ sheet: parsePnlSheet(grid()), xero: null, errors: [], readAt: '' }, 0, { month: '2026-11' });
  assert.deepEqual([first.monthly.months.length, first.monthly.since, first.biggest.lastKnown], [1, '2026-11', false]);
});

test('edit a line: it saves, and the totals, the split and the biggest costs all show the new figure at once', async () => {
  const s = fakeSheet();
  const before = financesView(await finOf(s), 0, { month: '2026-11', history: [OCT] });
  assert.deepEqual([before.companyExpenses!.total, before.monthly.months[0].client, before.monthly.months[0].all, before.biggest.lines[0].amount], [1601.5, 1099, 2901.5, 799]);
  // The page sends the name it shows (no mark) and the row; HQ keeps the sheet's own label.
  const r = await writeExpense(s, { block: 'company', row: 17, expectName: 'DiscoLike', name: 'DiscoLike', amount: 900 });
  assert.deepEqual([r.status, r.ok, r.total, r.warning, r.line?.name, r.line?.group], [200, true, 1702.5, undefined, 'DiscoLike', 'client']);
  assert.deepEqual(s.log, [`'goal'!B17:C17=[["DiscoLike (C)",900]]`], 'two cells, the label unchanged');
  const after = financesView(await finOf(s), 0, { month: '2026-11', history: [OCT] });
  assert.deepEqual([after.companyExpenses!.total, after.monthly.months[0].client, after.monthly.months[0].business, after.monthly.months[0].all], [1702.5, 1200, 502.5, 3002.5]);
  assert.deepEqual([after.biggest.lines[0].name, after.biggest.lines[0].amount, after.biggest.lines[0].change], ['DiscoLike', 900, 101]);
  // Moving a line to client operations moves its money between the two parts; all combined stays.
  const g = await writeExpense(s, { block: 'company', row: 12, expectName: 'Xero', name: 'Xero', amount: 32.5, group: 'client' });
  assert.equal(g.status, 200);
  assert.equal(s.log.at(-1), `'goal'!B12:C12=[["Xero (C)",32.5]]`);
  const moved = financesView(await finOf(s), 0, { month: '2026-11' }).monthly.months[0];
  assert.deepEqual([moved.client, moved.business, moved.all], [1232.5, 470, 3002.5]);
  // A personal edit moves Personal and All combined.
  await writeExpense(s, { block: 'personal', row: 1, expectName: 'Rent', name: 'Rent', amount: 1100 });
  const p = financesView(await finOf(s), 0, { month: '2026-11' });
  assert.deepEqual([p.monthly.months[0].personal, p.monthly.months[0].all, p.personal.expenses!.total], [1400, 3102.5, 1400]);
  // A stale page (the line's name changed in the meantime) is refused, with either spelling.
  assert.equal((await writeExpense(s, { block: 'company', row: 17, expectName: 'Clay', name: 'X', amount: 1 })).status, 409);
});

test('add a client operations line: written with (C), counted in client operations', async () => {
  const s = fakeSheet();
  const r = await writeExpense(s, { block: 'company', name: 'Clay', amount: 149, group: 'client' });
  assert.deepEqual([r.status, r.added, r.line?.name, r.line?.group, r.total], [200, true, 'Clay', 'client', 1750.5]);
  assert.match(s.log.at(-1)!, /\[\["Clay \(C\)",149\]\]$/);
  assert.deepEqual(monthlySplit(parsePnlSheet(await s.tab('x', 'goal')).company, null).client, 1248);
});

// ---------- over HTTP, with the months HQ keeps ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db; let server: http.Server; let port = 0;
let sheet = fakeSheet();
const at = {
  async list(table: string) { return table === 'tblcjRBGJEWh5KgOt' ? [{ id: 'recACME0000000001', fields: { Name: 'Acme Co', Status: 'Active', 'Client Type': 'Paying Client', ID: 5 } }] : []; },
  async get() { return null; },
  async create() { return 'recNEW0000000001'; },
  async update() { throw new Error('no writes'); },
};
const sheets = { tab: (...a: [string, string]) => sheet.tab(...a), meta: (id: string) => sheet.meta(id), batchUpdate: (id: string, r: unknown[]) => sheet.batchUpdate(id, r), writeRanges: (id: string, d: any) => sheet.writeRanges(id, d) };
function cfg(): Config { return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', RILEY: 'on' } as NodeJS.ProcessEnv), airtableApiKey: undefined }; }
function call(method: string, p: string, cookie: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, cookie, origin: `https://${host}`, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let b: any = null; try { b = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode ?? 0, body: b, text }); });
    });
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });
}
async function login(email: string, password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`; const data = JSON.stringify({ email, password });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? ''));
    });
    req.on('error', reject); req.write(data); req.end();
  });
}
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, sheets });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } });
beforeEach(async () => {
  _resetClientsCache(); _resetFinanceCache(); sheet = fakeSheet();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_finance_months RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
});

test('months HQ keeps: this month replaced on each read, earlier months read back newest first', { skip }, async () => {
  const s = parsePnlSheet(grid());
  const nov = new Date('2026-11-29T15:00:00Z');
  assert.equal(await keepMonth(db, s, nov), '2026-11');
  await keepMonth(db, { ...s, personal: null }, nov); // read again later in the month: replaced
  await keepMonth(db, s, new Date('2026-10-31T15:00:00Z'));
  await keepMonth(db, null, new Date('2026-09-30T15:00:00Z')); // nothing read: nothing kept
  const rows = (await db.query(`SELECT month, personal FROM hq_finance_months ORDER BY month`)).rows;
  assert.deepEqual(rows.map((r: any) => [r.month, r.personal === null ? null : Number(r.personal)]), [['2026-10', 1300], ['2026-11', null]]);
  const kept = await keptMonths(db, '2026-12');
  assert.deepEqual(kept.map((k) => [k.month, k.client, k.all]), [['2026-11', 1099, null], ['2026-10', 1099, 2901.5]]);
  assert.equal(kept[1].lines.length, 9);
  assert.equal(monthOf(new Date('2026-12-01T03:00:00Z')), '2026-11', 'a New York month');
});

test('Finances over HTTP: the split and the change from last month; an edit shows everywhere on the next read; members get 403', { skip }, async () => {
  const month = monthOf(new Date());
  await db.query(`INSERT INTO hq_finance_months (month, client, business, personal, lines) VALUES ($1, 1049, 452.5, 1250, $2)`, [prevMonth(month), JSON.stringify(OCT.lines)]);
  const alex = await login('alex@dulcy.io', PW);
  const f = await call('GET', '/hq/api/finances', alex);
  assert.equal(f.status, 200, f.text);
  assert.deepEqual(f.body.monthly.months.map((m: any) => [m.month, m.client, m.business, m.personal, m.all]), [[month, 1099, 502.5, 1300, 2901.5], [prevMonth(month), 1049, 452.5, 1250, 2751.5]]);
  assert.deepEqual([f.body.biggest.lastKnown, f.body.biggest.lines[2].name, f.body.biggest.lines[2].change], [true, 'Email Bison', 50]);
  assert.ok(!/\((M|C|P|O)\)/.test(JSON.stringify(f.body)), 'no marks anywhere on the page');
  const edit = await call('POST', '/hq/api/finances/expenses', alex, { block: 'company', row: 15, expectName: 'Email Bison', name: 'Email Bison', amount: 350 });
  assert.equal(edit.status, 200, edit.text);
  const g = await call('GET', '/hq/api/finances', alex);
  assert.deepEqual([g.body.companyExpenses.total, g.body.monthly.months[0].client, g.body.monthly.months[0].all, g.body.biggest.lines.find((l: any) => l.name === 'Email Bison').change], [1651.5, 1149, 2951.5, 100]);
  const kept = (await db.query(`SELECT client FROM hq_finance_months WHERE month = $1`, [month])).rows[0];
  assert.equal(Number(kept.client), 1149, "this month's kept row follows the edit");
  const josh = await login('josh@dulcy.io', 'josh long password 1');
  assert.equal((await call('GET', '/hq/api/finances', josh)).status, 403);
});
