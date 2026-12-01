// HQ round 6 (Alex voice memo, 2026-11-28 afternoon): Finances shows every cost line (personal and
// company) and lets the owner edit and add expense lines, written to the P/L sheet the page reads; the
// Team → Agent conversations feed gets real agent hand-offs. Every figure is made up; every service is
// a fake (the sheet is an in-memory grid that keeps its SUM ranges the way Google Sheets does).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser, type HqUser } from '../src/hq/auth.js';
import { checkExpense, money, parseCompanyExpenses, parsePnlSheet, writeExpense, _resetFinanceCache, type SheetsWriter } from '../src/hq/finance.js';
import { _resetClientsCache } from '../src/hq/clients.js';
import { recordHandoff } from '../src/hq/handoffs.js';
import { agentConversation, agentConversations, topicOf } from '../src/hq/agentTalk.js';
import { afterJob } from '../src/instant/afterJob.js';

// ---------- the P/L sheet: the real tab's shape (made-up figures) ----------
// Home block (personal) with its total and "which card pays"; then the company block, ending at
// TOTAL MONTHLY, with blank and label-only rows inside it; then the sheet's own split.
function grid(): string[][] {
  return [
    ['Home', 'Rent', '$1,000.00', '', '', '', 'DATE'],
    ['555-000-0000', 'Taxes', '$200.00'],
    ['', 'HOA', '', '50'],
    ['', 'Loan', '$100.00'],
    ['', '', '$1,300.00'],
    [],
    ['', 'Card A', '$1,300.00'],
    [],
    [],
    ['1', 'Payroll (P)', '$400.00'],
    ['', '', '', '400', 'Josh (CES)'],
    ['2', 'Xero (M)', '$32.50'],
    [],
    ['', 'Calendly (M)', '$12.00', '', 'https://example.com/receipt'],
    ['', 'Framer (M)', '$50.00', '225'],
    ['', 'Label only'],
    ['', 'DiscoLike (C)', '$799.00'],
    [],
    ['', 'TOTAL MONTHLY', '$1,293.50', '', 'Goal'],
    ['', 'Client Operations', '$799.00'],
    ['', 'Business Operations', '$494.50'],
    [],
  ];
}

test('P/L sheet: every company cost line down to TOTAL MONTHLY, with sheet rows; the personal block keeps its rows and total row', () => {
  const s = parsePnlSheet(grid());
  assert.deepEqual(s.personal!.lines.map((l) => [l.name, l.row]), [['Rent', 1], ['Taxes', 2], ['HOA', 3], ['Loan', 4]]);
  assert.deepEqual([s.personal!.total, s.personal!.totalRow], [1300, 5]);
  const c = parseCompanyExpenses(grid())!;
  assert.deepEqual(c.lines.map((l) => [l.name, l.amount, l.row]), [['Payroll (P)', 400, 10], ['Xero (M)', 32.5, 12], ['Calendly (M)', 12, 14], ['Framer (M)', 50, 15], ['DiscoLike (C)', 799, 17]]);
  assert.deepEqual([c.total, c.totalFrom, c.totalRow], [1293.5, 'sheet', 19]);
  assert.deepEqual(c.parts, [{ name: 'Client Operations', amount: 799 }, { name: 'Business Operations', amount: 494.5 }]);
  const text = JSON.stringify(c);
  for (const never of ['555-000-0000', 'example.com', 'Josh (CES)', 'Label only']) assert.ok(!text.includes(never), `${never} is not read out`);
  assert.equal(parseCompanyExpenses([['Home', 'Rent', '$1.00'], ['', '', '$1.00']]), null, 'no TOTAL MONTHLY row = no company block');
});

test('expense input: a name and a number; no formulas, no negative or huge amounts', () => {
  assert.deepEqual(checkExpense({ block: 'company', name: '  Slack  (M) ', amount: '$17.50' }), { block: 'company', row: null, expectName: '', name: 'Slack', amount: 17.5 }, 'round 9: the old M / C / P marks are dropped');
  for (const bad of [{ block: 'x', name: 'A', amount: 1 }, { block: 'personal', name: '', amount: 1 }, { block: 'personal', name: '=IMPORTXML("x")', amount: 1 }, { block: 'personal', name: 'A', amount: -1 }, { block: 'personal', name: 'A', amount: 2_000_000 }, { block: 'personal', name: 'A', amount: '' }, { block: 'personal', name: 'A', amount: 1, row: 0 }]) {
    assert.ok('error' in checkExpense(bad), JSON.stringify(bad));
  }
});

/** An in-memory sheet: cells by row/column, SUM ranges that grow when a row is inserted inside them (like Google Sheets). */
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
        log.push(`insert ${i} inherit=${q.insertDimension.inheritFromBefore}`);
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

test('edit a line: only its label and monthly cells are written, after checking the name; the sheet total moves by the change', async () => {
  const s = fakeSheet();
  const r = await writeExpense(s, { block: 'company', row: 12, expectName: 'Xero (M)', name: 'Xero (M)', amount: 40 });
  assert.deepEqual([r.status, r.ok, r.total, r.warning], [200, true, 1301, undefined]);
  assert.deepEqual(s.log, [`'goal'!B12:C12=[["Xero (M)",40]]`], 'two cells, nothing else');
  const stale = await writeExpense(s, { block: 'company', row: 12, expectName: 'Google (M)', name: 'X', amount: 1 });
  assert.equal(stale.status, 409, 'the sheet moved since the page read it');
  assert.equal((await writeExpense(s, { block: 'company', row: 11, expectName: '', name: 'X', amount: 1 })).status, 409, 'not a line of the block');
});

test('add a line: a row inserted just above the last row of the list, inside the SUM range, so the sheet total counts it', async () => {
  const s = fakeSheet();
  const r = await writeExpense(s, { block: 'company', name: 'Slack (M)', amount: 17.5 });
  assert.deepEqual([r.status, r.added, r.line?.row, r.total], [200, true, 18, 1311]);
  assert.deepEqual(s.log, ['insert 17 inherit=true', `'goal'!B18:C18=[["Slack",17.5]]`], 'round 9: written without the old mark');
  const c = parseCompanyExpenses(await s.tab('x', 'goal'))!;
  assert.deepEqual([c.totalRow, c.lines.map((l) => l.name)], [20, ['Payroll (P)', 'Xero (M)', 'Calendly (M)', 'Framer (M)', 'DiscoLike (C)', 'Slack']]);
  const p = await writeExpense(s, { block: 'personal', name: 'Gym', amount: 30 });
  assert.deepEqual([p.status, p.line?.row, p.total], [200, 4, 1330], 'personal: above the last line, inside SUM(C1:C4)');
  assert.deepEqual(parsePnlSheet(await s.tab('x', 'goal')).personal!.lines.map((l) => l.name), ['Rent', 'Taxes', 'HOA', 'Gym', 'Loan']);
});

test('a total formula that leaves the new row out is reported, not hidden', async () => {
  // A sheet whose total does not count the new row: the write lands but the total does not move.
  const t = fakeSheet();
  const tab = t.tab.bind(t); let frozen: string[][] | null = null;
  t.tab = async () => { const r = await tab('x', 'goal'); if (!frozen) { frozen = r; return r; } const x = r.map((row) => [...row]); x[19][2] = frozen[18][2]; return x; };
  const r = await writeExpense(t, { block: 'company', name: 'Thing', amount: 10 });
  assert.match(String(r.warning), /total moved by 0\.00 instead of 10\.00: check the total formula/);
});

// ---------- over HTTP (owner only; Activity Log row without money) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db; let server: http.Server; let port = 0;
let sheet = fakeSheet();
const created: { table: string; fields: Record<string, unknown> }[] = [];
const at = {
  async list(table: string) { return table === 'tblcjRBGJEWh5KgOt' ? [{ id: 'recACME0000000001', fields: { Name: 'Acme Co', Status: 'Active', 'Client Type': 'Paying Client', ID: 5 } }] : []; },
  async get() { return null; },
  async create(table: string, fields: Record<string, unknown>) { created.push({ table, fields }); return 'recNEW0000000001'; },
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
  _resetClientsCache(); _resetFinanceCache(); sheet = fakeSheet(); created.length = 0;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_agent_handoffs, hq_agent_tasks, hq_chat_threads, hq_chat_messages RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
});

test('Finances: every company cost line comes with the page (editable); members get 403 and nothing is written', { skip }, async () => {
  const alex = await login('alex@dulcy.io', PW);
  const f = await call('GET', '/hq/api/finances', alex);
  assert.equal(f.status, 200, f.text);
  assert.deepEqual([f.body.companyExpenses.lines.length, f.body.companyExpenses.total, f.body.edit.sheet], [5, 1293.5, true]);
  assert.match(f.body.edit.sheetUrl, /^https:\/\/docs\.google\.com\/spreadsheets\/d\//);
  const josh = await login('josh@dulcy.io', 'josh long password 1');
  const no = await call('POST', '/hq/api/finances/expenses', josh, { block: 'company', name: 'X', amount: 1 });
  assert.equal(no.status, 403);
  assert.deepEqual([sheet.log.length, created.length], [0, 0]);
});

test('Finances: the owner adds and edits a line; the page rereads; one Activity Log row with no names or amounts', { skip }, async () => {
  const alex = await login('alex@dulcy.io', PW);
  await call('GET', '/hq/api/finances', alex); // cached for 5 minutes …
  const add = await call('POST', '/hq/api/finances/expenses', alex, { block: 'company', name: 'Slack (M)', amount: 17.5 });
  assert.equal(add.status, 200, add.text);
  assert.deepEqual([add.body.ok, add.body.added, add.body.total], [true, true, 1311]);
  const f = await call('GET', '/hq/api/finances', alex); // … but a write drops the cache
  assert.equal(f.body.companyExpenses.total, 1311);
  const edit = await call('POST', '/hq/api/finances/expenses', alex, { block: 'personal', row: 1, expectName: 'Rent', name: 'Rent', amount: 1100 });
  assert.deepEqual([edit.status, edit.body.total], [200, 1400]);
  assert.equal((await call('POST', '/hq/api/finances/expenses', alex, { block: 'personal', name: '=1+1', amount: 1 })).status, 400);
  const logs = created.filter((c) => c.table === 'tbl4DK6tEuy2ZEmbP');
  assert.equal(logs.length, 2, 'one Activity Log row per write');
  const text = JSON.stringify(logs);
  for (const never of ['Slack', '17.5', 'Rent', '1100', '1,100']) assert.ok(!text.includes(never), `${never} stays out of the Activity Log (members can read Airtable)`);
  assert.match(text, /P\/L sheet line added in HQ \(company expenses\)/);
});

// ---------- agent conversations: real hand-offs ----------
test('agent conversations: a failed job hands to Riley, Atlas hands to Scribe and Scout; shown newest first; members never see Ledger or Sienna', { skip }, async () => {
  const c = cfg();
  // A Scout list step fails: afterJob starts Riley and writes the hand-off once (the same job seen twice = one row).
  const out = await afterJob(db, c, { id: 9001, kind: 'leadlist.verify', record_id: 'recLIST0000000001' }, 'failed');
  assert.ok(out.some((x) => x.startsWith('riley.collect:')), out.join(','));
  await afterJob(db, c, { id: 9001, kind: 'leadlist.verify', record_id: 'recLIST0000000001' }, 'failed');
  assert.equal(await recordHandoff(db, { from: 'Atlas', to: 'Scribe', title: 'Write the copy for Roofers', key: 'scribe-copy:1:1' }), true);
  assert.equal(await recordHandoff(db, { from: 'Atlas', to: 'Scribe', title: 'Write the copy for Roofers', key: 'scribe-copy:1:1' }), false, 'once per key');
  assert.equal(await recordHandoff(db, { from: 'Atlas', to: 'Atlas', title: 'same agent' }), false, 'not a hand-off');
  await recordHandoff(db, { from: 'Ledger', to: 'Riley', title: 'Xero read failed' });
  await db.query(`UPDATE hq_agent_handoffs SET created_at = now() + (id || ' minutes')::interval`);
  const ids = (await db.query(`SELECT id FROM hq_users ORDER BY id`)).rows.map((r) => Number(r.id));
  const owner: HqUser = { id: ids[0], email: 'alex@dulcy.io', name: 'Alex', role: 'owner' };
  const member: HqUser = { id: ids[1], email: 'josh@dulcy.io', name: 'Josh', role: 'member' };
  const all = await agentConversations(db, owner);
  assert.deepEqual(all.map((x) => [x.from, x.to]), [['Ledger', 'Riley'], ['Atlas', 'Scribe'], ['Scout', 'Riley']], 'newest first');
  assert.equal(all[2].title, 'leadlist.verify', 'a job hand-off: one conversation per job kind');
  assert.match(all[2].preview, /^leadlist\.verify failed \(job 9001\): find the cause/);
  assert.deepEqual((await agentConversations(db, member)).map((x) => x.to), ['Scribe', 'Riley'], 'a member never sees Ledger');
  assert.deepEqual((await agentConversations(db, owner, { agent: 'Scribe' })).map((x) => x.id), [all[1].id]);
  const open = await agentConversation(db, owner, all[1].id);
  assert.deepEqual([open?.exchange.kind, open?.messages[0].author], ['handoff', 'Atlas']);
  assert.match(open!.messages[0].text, /^Scribe, over to you: Write the copy for Roofers/);
  assert.equal(await agentConversation(db, member, all[0].id), null);
  // Over HTTP, the same feed.
  const alex = await login('alex@dulcy.io', PW);
  const r = await call('GET', '/hq/api/team/conversations', alex);
  assert.deepEqual(r.body.conversations.slice(0, 3).map((x: any) => x.id), all.map((x) => x.id));
  assert.equal((await call('GET', `/hq/api/team/conversations/${all[1].id}`, alex)).status, 200);
  // 2026-12-01: one conversation per pair of agents and topic: three steps on one campaign are one thread, in order.
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: 'Run Company Sample: Roofers Q1' });
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: 'Expand companies to 2,000: Roofers Q1' });
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: 'Check TAM: Dentists' });
  const scout = await agentConversations(db, owner, { agent: 'Scout' });
  const roofers = scout.find((x) => x.title === 'Roofers Q1')!;
  assert.equal(roofers.messages, 2, 'two hand-offs, one thread');
  assert.match(roofers.id, /^thread-[0-9a-f]{12}$/);
  assert.ok(scout.some((x) => x.title === 'Dentists' && x.messages === 1), 'another topic: its own thread');
  const thread = await agentConversation(db, owner, roofers.id);
  assert.deepEqual(thread!.messages.map((m) => m.text.split('\n')[0]), ['Scout, over to you: Run Company Sample: Roofers Q1', 'Scout, over to you: Expand companies to 2,000: Roofers Q1'], 'oldest first');
  assert.equal((await call('GET', `/hq/api/team/conversations/${roofers.id}`, alex)).status, 200);
  assert.equal(topicOf('Write the copy for Roofers (round 2)'), 'Roofers');
  assert.equal(topicOf('Re-run leadlist.verify (job 7) after Alex\'s ✅: x', 'leadlist.verify'), 'leadlist.verify');
  assert.equal(topicOf('Check the list', 'leadlist.qa'), 'leadlist.qa', 'no subject in the title: the job kind');
});
