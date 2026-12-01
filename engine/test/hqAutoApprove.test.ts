// Auto-approve per agent (Alex 2026-11-30): on / off / an end date, what still waits (purchases, payments, deletes),
// the decisions-loop tick approving through the same path as HQ's Approve, and the owner-only route.
// Never calls a real service: Airtable is a fake.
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
import { upsertUser } from '../src/hq/auth.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import {
  AUTO_BY, autoApproveLog, autoApproveStates, autoApproveTick, autoApprovedSince, bannerText, holdReason, setAutoApprove, untilText, validateChange, waitLine,
} from '../src/hq/autoApprove.js';
import { writeBrief } from '../src/agents/ada.js';
import { AGENT_NAMES } from '../src/hq/agents.js';
import { OFF_LISTS, offCardFields } from '../src/agents/rileyN8nOff.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;

let tables: Record<string, Record<string, Record<string, unknown>>>;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: String(fields._created ?? '2026-11-25T10:00:00.000Z') })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f }, createdTime: String(f._created ?? '') } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recNEW${String(Object.keys(tables[table] ?? {}).length).padStart(11, '0')}`; (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign(((tables[table] ??= {})[id] ??= {}), fields); },
};
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, headers: res.headers }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login(email: string) {
  const r = await call('POST', '/hq/api/auth/login', { body: { email, password: PW } });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqauto-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  // Leave every toggle off: the test DB is shared, and an agent left on would approve other test files' waiting cards.
  if (!skip) { await db.query('TRUNCATE hq_agent_autoapprove, hq_agent_autoapprove_log, hq_autoapproved'); server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  tables = {};
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_agent_tasks, hq_agent_autoapprove, hq_agent_autoapprove_log, hq_autoapproved RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});

const card = (o: Partial<{ action: string; pile: string; title: string; fix: string; isReply: boolean }>) => ({ action: 'None', pile: 'Fixes', title: 'Fix the intake node', fix: 'Patch the webhook mapping', isReply: false, ...o }) as any;

// ---------- what waits (pure) ----------
test('holdReason: only purchases, payments and deletes wait; sends, launches, credits and Riley fixes are approved', () => {
  // Alex's correction (2026-11-30): with the toggle on it can spend credits, send to clients and launch.
  for (const action of ['Apply Riley Fix', 'None', 'Approve Campaign Copy', 'Email Free Campaign', 'Approve List Size', 'Approve Campaign Plan', 'Resume Campaign', 'Start No Show Sequence', 'Switch Off n8n Workflows', 'Launch Campaign'])
    assert.equal(holdReason(card({ action })), null, action);
  assert.equal(holdReason(card({ action: 'Approve Reply', isReply: true, pile: 'Replies', fix: 'Happy to share pricing: you pay per call.' })), null, 'a reply is sent; its words are not an action');
  assert.equal(holdReason(card({ action: 'None', title: 'Send the client their weekly report', fix: 'Email the client the PDF' })), null);
  assert.equal(holdReason(card({ action: 'None', title: 'Spend 2,000 DiscoLike credits on the next pull' })), null);
  // Still waiting.
  assert.match(String(holdReason(card({ action: 'Approve Purchase' }))), /buys/);
  assert.match(String(holdReason(card({ action: 'Approve Onboarding Purchase' }))), /domains and inboxes/);
  assert.match(String(holdReason(card({ title: 'Buy 2 replacement domains', fix: 'Order with Cheap Inboxes' }))), /buys something or moves money/);
  assert.match(String(holdReason(card({ title: 'Payroll for Josh', fix: 'Pay $200 through Wise' }))), /moves money/);
  assert.match(String(holdReason(card({ title: 'Clean up', fix: 'Delete the 3 duplicate campaigns' }))), /deletes something/);
  assert.match(String(holdReason(card({ pile: 'Money', title: 'Invoice yes or no' }))), /money card/);
});

test('holdReason: the real "Switch Off n8n Workflows" cards are auto-approvable (Alex 2026-11-30)', () => {
  // The cards exactly as Riley posts them (both lists): they only deactivate, never delete or buy.
  for (const l of Object.values(OFF_LISTS)) {
    const f = offCardFields(l, true);
    assert.equal(holdReason(card({ action: String(f[DF.action]), pile: 'Fixes', title: String(f[DF.title]), fix: String(f[DF.fix]) })), null, l.key);
  }
});

test('default is off: no row, a new agent or every agent before any change', { skip }, async () => {
  const states = await autoApproveStates(db, T0);
  assert.deepEqual(states.map((a) => a.agent), [...AGENT_NAMES]);
  assert.ok(states.every((a) => !a.on && a.until === null && a.label === ''), 'every agent starts off');
  // One agent switched on leaves every other agent (no row) off.
  await setAutoApprove(db, 'Riley', { on: true }, 'Alex', T0);
  const after = await autoApproveStates(db, min(1));
  assert.deepEqual(after.filter((a) => a.on).map((a) => a.agent), ['Riley']);
  // A row for an agent HQ does not know (e.g. one added later and removed) never switches anyone on.
  await db.query(`INSERT INTO hq_agent_autoapprove (agent, is_on, until, set_by, set_at) VALUES ('Newbie', true, NULL, 'Alex', $1)`, [T0]);
  assert.ok(!(await autoApproveStates(db, min(1))).some((a) => (a.agent as string) === 'Newbie'));
  // Nothing on at all: the tick approves nothing and reads no Airtable.
  await setAutoApprove(db, 'Riley', { on: false }, 'Alex', min(2));
  seed();
  assert.deepEqual(await autoApproveTick(db, cfg(), { ...at, async list() { throw new Error('Airtable read with nothing on'); } } as any, min(3)), { approved: 0, held: 0 });
  assert.equal(status('recFIX00000000001'), 'Waiting');
});

test('label: "Tue 6 pm" in Eastern time; the banner says what still waits', () => {
  const now = new Date('2026-11-30T15:00:00Z'); // Mon 10 am ET
  assert.equal(untilText('2026-12-01T23:00:00Z', now), 'Tue 6 pm');
  assert.equal(untilText('2026-12-01T23:30:00Z', now), 'Tue 6:30 pm');
  assert.equal(untilText('2026-12-08T23:00:00Z', now), 'Tue Dec 8, 6 pm');
  assert.equal(bannerText({ agent: 'Riley', label: 'until Tue 6 pm' }), 'Auto-approve on for Riley until Tue 6 pm (purchases, payments and deletes still wait for you)');
  assert.deepEqual(validateChange({ on: 'yes' }, now), { error: 'on must be true or false' });
  assert.deepEqual(validateChange({ on: true, until: '2026-11-30T14:00:00Z' }, now), { error: 'the end must be in the future' });
  assert.ok('error' in validateChange({ on: true, until: '2027-06-01T00:00:00Z' }, now), 'no more than 60 days');
  assert.deepEqual(validateChange({ on: false, until: '2026-12-01T23:00:00Z' }, now), { on: false, until: null });
});

// ---------- on, off, expiry ----------
const T0 = new Date('2026-11-30T15:00:00.000Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

test('on / off / end date: stored, every change logged, the end date switches it off', { skip }, async () => {
  let r = await setAutoApprove(db, 'riley', { on: true, until: '2026-12-01T23:00:00Z' }, 'Alex', T0);
  assert.equal(r.status, 200);
  assert.deepEqual([r.state?.agent, r.state?.on, r.state?.label], ['Riley', true, 'until Tue 6 pm']);
  assert.equal((await autoApproveStates(db, min(60))).find((a) => a.agent === 'Riley')?.on, true);
  // Past the end: off, and the log says so.
  const later = new Date('2026-12-02T00:00:00Z');
  assert.equal((await autoApproveStates(db, later)).find((a) => a.agent === 'Riley')?.on, false);
  let log = await autoApproveLog(db, 'Riley');
  assert.deepEqual(log.map((x) => [x.on, x.by]), [[false, 'End date'], [true, 'Alex']]);
  // On with no end, then off.
  r = await setAutoApprove(db, 'Riley', { on: true }, 'Alex', later);
  assert.equal(r.state?.label, 'until you turn it off');
  r = await setAutoApprove(db, 'Riley', { on: false }, 'Alex', new Date(later.getTime() + 60_000));
  assert.equal(r.state?.on, false);
  log = await autoApproveLog(db, 'Riley');
  assert.deepEqual(log.map((x) => x.note), ['off', 'on until turned off', 'the end date passed', 'on until 2026-12-01T23:00:00.000Z']);
  assert.equal((await setAutoApprove(db, 'Nobody', { on: true }, 'Alex')).status, 404);
});

// ---------- the tick ----------
function seed() {
  const d = (agent: string, title: string, action: string, created: Date, extra: Record<string, unknown> = {}) => ({ [DF.title]: title, [DF.agent]: agent, [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.issue]: 'Something broke', [DF.fix]: title, [DF.action]: action, _created: created.toISOString(), ...extra });
  tables[DECISIONS] = {
    recFIX00000000001: d('Riley', 'Patch the intake webhook mapping', 'Apply Riley Fix', min(1), { [DF.actionInput]: '{"issueId":"x"}' }),
    recMAN00000000002: d('Riley', 'Re-run the reply sync', 'None', min(2)),
    recBUY00000000003: d('Riley', 'Buy 2 replacement domains', 'Approve Purchase', min(3)),
    recDEL00000000004: d('Riley', 'Delete the 3 stuck test campaigns', 'None', min(4)),
    recOLD00000000005: d('Riley', 'An older fix', 'Apply Riley Fix', min(-30)),
    recATL00000000006: d('Atlas', 'Approve the copy for Acme', 'Approve Campaign Copy', min(5)),
    recN8N00000000007: d('Riley', 'Switch off the 35 Apify scraper workflows in n8n', 'Switch Off n8n Workflows', min(-60), { [DF.actionInput]: '{"list":"apify","count":35}' }),
    recPAY00000000008: d('Riley', 'Renew the n8n plan', 'None', min(-45), { [DF.fix]: 'Pay the n8n invoice by card' }),
    recMNY00000000009: d('Ledger', 'Approve this cost', 'None', min(-40)),
  };
}
const status = (id: string) => tables[DECISIONS][id][DF.status];

test('tick: with Riley on, her cards (also the ones already waiting) are approved like Approve in HQ; purchases, payments, money and deletes wait', { skip }, async () => {
  seed();
  await setAutoApprove(db, 'Riley', { on: true, until: '2026-12-01T23:00:00Z' }, 'Alex', T0);
  await setAutoApprove(db, 'Ledger', { on: true }, 'Alex', T0); // Ledger's money cards still wait
  const r = await autoApproveTick(db, cfg(), at as any, min(10));
  assert.deepEqual(r, { approved: 4, held: 4 });
  assert.equal(status('recFIX00000000001'), 'Approved');
  assert.equal(tables[DECISIONS].recFIX00000000001[DF.decidedBy], AUTO_BY);
  assert.equal(status('recMAN00000000002'), 'Approved');
  // Made before the toggle went on (Alex 2026-11-30: "include them"): approved too.
  assert.equal(status('recOLD00000000005'), 'Approved');
  assert.equal(tables[DECISIONS].recOLD00000000005[DF.decidedBy], AUTO_BY);
  // Switching off n8n workflows may be auto-approved (Alex 2026-11-30), also an older card.
  assert.equal(status('recN8N00000000007'), 'Approved');
  // Still waiting: a purchase, a delete, a payment, a money card (all older than the toggle too), and another agent's card.
  for (const id of ['recBUY00000000003', 'recDEL00000000004', 'recPAY00000000008', 'recMNY00000000009', 'recATL00000000006']) assert.equal(status(id), 'Waiting', id);
  // The card that runs nothing became Riley's task, linked to the card (the same as an HQ approve).
  const t = (await db.query(`SELECT agent, title, decision_rec FROM hq_agent_tasks`)).rows;
  assert.deepEqual(t.map((x) => [x.agent, x.title, x.decision_rec]), [['Riley', 'Re-run the reply sync', 'recMAN00000000002']]);
  const list = await autoApprovedSince(db, T0);
  assert.deepEqual(list.map((x) => x.id).sort(), ['recFIX00000000001', 'recMAN00000000002', 'recN8N00000000007', 'recOLD00000000005']);
  // The lines on the waiting cards.
  const on = (await autoApproveStates(db, min(10))).filter((a) => a.on);
  const asCard = (id: string) => ({ agent: String(tables[DECISIONS][id][DF.agent]), created: String(tables[DECISIONS][id]._created), action: String(tables[DECISIONS][id][DF.action]), pile: 'Fixes', title: String(tables[DECISIONS][id][DF.title]), fix: String(tables[DECISIONS][id][DF.fix]), isReply: false }) as any;
  assert.match(String(waitLine(asCard('recBUY00000000003'), on)), /^Auto-approve is on for Riley, but this one waits for you: it buys something/);
  assert.match(String(waitLine({ ...asCard('recMNY00000000009'), pile: 'Money' }, on)), /^Auto-approve is on for Ledger, but this one waits for you: it is a money card/);
  assert.equal(waitLine(asCard('recATL00000000006'), on), null, 'Atlas has no toggle on');
  // A second tick does nothing more.
  assert.deepEqual(await autoApproveTick(db, cfg(), at as any, min(11)), { approved: 0, held: 4 });
});

test('tick: off or past the end date approves nothing', { skip }, async () => {
  seed();
  await setAutoApprove(db, 'Riley', { on: true, until: '2026-11-30T16:00:00Z' }, 'Alex', T0);
  assert.deepEqual(await autoApproveTick(db, cfg(), at as any, new Date('2026-11-30T17:00:00Z')), { approved: 0, held: 0 });
  assert.equal(status('recFIX00000000001'), 'Waiting');
  await setAutoApprove(db, 'Riley', { on: false }, 'Alex', T0);
  assert.deepEqual(await autoApproveTick(db, cfg(), at as any, min(10)), { approved: 0, held: 0 });
  assert.equal(status('recMAN00000000002'), 'Waiting');
});

test('Ada\'s brief lists what was auto-approved', () => {
  const text = writeBrief({ now: T0, decisions: [], replies: [], campaigns: [], accounts: [], purchases: 0, activity: [], clientName: (x) => x,
    autoApproved: [{ agent: 'Riley', title: 'Patch the intake webhook mapping', client: 'Dulcy' }], autoOn: [{ agent: 'Riley', label: 'until Tue 6 pm' }] });
  assert.match(text, /\*Auto-approved \(last 24 h\):\* 1 card \(Riley 1\) · on: Riley until Tue 6 pm/);
  assert.match(text, /• Riley: Patch the intake webhook mapping \(Dulcy\)/);
  assert.doesNotMatch(writeBrief({ now: T0, decisions: [], replies: [], campaigns: [], accounts: [], purchases: 0, activity: [], clientName: (x) => x }), /Auto-approved/);
});

// ---------- the owner-only route ----------
test('route: only the owner sets it or sees it; members get 403 and no toggle', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const josh = await login('josh@dulcy.io');
  assert.ok(alex && josh);
  const until = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const no = await call('POST', '/hq/api/agents/Riley/auto-approve', { cookie: josh, body: { on: true } });
  assert.equal(no.status, 403);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_autoapprove`)).rows[0].n, 0);
  const bad = await call('POST', '/hq/api/agents/Riley/auto-approve', { cookie: alex, body: { on: true, until: '2020-01-01T00:00:00Z' } });
  assert.equal(bad.status, 400);
  const ok = await call('POST', '/hq/api/agents/Riley/auto-approve', { cookie: alex, body: { on: true, until } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.state.on, true);
  // The agent page and the Team list: the owner sees the toggle and its log; a member never does.
  const mine = await call('GET', '/hq/api/agents/Riley', { cookie: alex });
  assert.equal(mine.body.autoApprove.on, true);
  assert.equal(mine.body.autoApprove.log[0].by, 'Alex');
  const theirs = await call('GET', '/hq/api/agents/Riley', { cookie: josh });
  assert.equal(theirs.status, 200);
  assert.ok(!('autoApprove' in theirs.body));
  const team = await call('GET', '/hq/api/agents', { cookie: josh });
  assert.ok(team.body.agents.every((a: any) => !('autoApprove' in a)));
  // Decisions: the banner and the line on a waiting card, owner only.
  tables[DECISIONS] = { recBUY00000000003: { [DF.title]: 'Buy 2 domains', [DF.agent]: 'Riley', [DF.status]: 'Waiting', [DF.action]: 'Approve Purchase', [DF.fix]: 'Buy 2 domains', _created: new Date().toISOString() } };
  const d = await call('GET', '/hq/api/decisions', { cookie: alex });
  assert.equal(d.status, 200);
  assert.match(d.body.autoApprove[0].banner, /^Auto-approve on for Riley until .+ \(purchases, payments and deletes still wait for you\)$/);
  assert.match(d.body.piles.Fixes[0].autoHold, /waits for you: it buys something/);
  const dm = await call('GET', '/hq/api/decisions', { cookie: josh });
  // A member sees only Ada's and Echo's cards (2026-12-01): no Fixes pile, no auto-approve.
  assert.ok(!('autoApprove' in dm.body) && dm.body.piles.Fixes === undefined);
});
