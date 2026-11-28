// Money needs Google sign-in (MONEY_REQUIRES_GOOGLE, Alex 2026-11-28 for Plaid's security review).
// Off by default. On: an owner's password session gets 403 on every money route; a Google session passes.
// Google is a fake fetch; nothing leaves the machine.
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
import { MONEY_GOOGLE_ERROR, moneyGoogleWarning, moneyLock, upsertUser } from '../src/hq/auth.js';
import { isMoneyRoute } from '../src/hq/server.js';
import { _resetPlaidCache } from '../src/hq/plaid.js';

const SECRET = 'e'.repeat(40);
const GOOGLE = { HQ_GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', HQ_GOOGLE_CLIENT_SECRET: 'shh' };

// ---------- pure ----------
test('config: MONEY_REQUIRES_GOOGLE is off unless set to on', () => {
  const base = { ENGINE_SECRET: SECRET, DATABASE_URL: 'postgres://x' };
  assert.equal(loadConfig(base as NodeJS.ProcessEnv).moneyRequiresGoogle, false);
  assert.equal(loadConfig({ ...base, MONEY_REQUIRES_GOOGLE: 'yes' } as NodeJS.ProcessEnv).moneyRequiresGoogle, false);
  assert.equal(loadConfig({ ...base, MONEY_REQUIRES_GOOGLE: ' ON ' } as NodeJS.ProcessEnv).moneyRequiresGoogle, true);
});

test('moneyLock: off = nobody locked; on = only a Google session passes; Google not set up = locked for all (fail closed)', () => {
  const off = { moneyRequiresGoogle: false, hqGoogleClientId: 'c', hqGoogleClientSecret: 's' };
  const on = { ...off, moneyRequiresGoogle: true };
  const noGoogle = { moneyRequiresGoogle: true, hqGoogleClientId: undefined, hqGoogleClientSecret: undefined };
  assert.equal(moneyLock(off, { loginMethod: 'password' }), null);
  assert.equal(moneyLock(on, { loginMethod: 'password' }), 'google');
  assert.equal(moneyLock(on, {}), 'google', 'unknown method counts as password');
  assert.equal(moneyLock(on, { loginMethod: 'google' }), null);
  assert.equal(moneyLock(noGoogle, { loginMethod: 'google' }), 'google-off');
  assert.equal(moneyLock(noGoogle, { loginMethod: 'password' }), 'google-off');
  assert.equal(moneyGoogleWarning(off), null);
  assert.equal(moneyGoogleWarning(on), null);
  assert.match(String(moneyGoogleWarning(noGoogle)), /MONEY_REQUIRES_GOOGLE is on but Google sign-in is not set up/);
});

test('isMoneyRoute: Finances, Plaid, expenses, invoices, agency numbers, profit, Sales, inbox cost + Buy; not the rest', () => {
  for (const p of ['/hq/api/finances', '/hq/api/finances/personal', '/hq/api/finances/personal/link-token', '/hq/api/finances/expenses', '/hq/api/finances/invoices/abc',
    '/hq/api/clients/numbers', '/hq/api/clients/finance', '/hq/api/clients/profit', '/hq/api/sales', '/hq/api/sales/insights', '/hq/api/sales/pricing',
    '/hq/api/deliverability/costs', '/hq/api/deliverability/buy']) assert.equal(isMoneyRoute(p), true, p);
  for (const p of ['/hq/api/me', '/hq/api/clients', '/hq/api/clients/results', '/hq/api/financesx', '/hq/api/salesy', '/hq/api/inbox', '/hq/api/deliverability/limits/preview'])
    assert.equal(isMoneyRoute(p), false, p);
});

// ---------- over HTTP ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const at = { async list() { return []; }, async get() { return null; }, async create() { throw new Error('no writes'); }, async update() { throw new Error('no writes'); } };
const fakeGoogle = (async (_u: any, init: any) => {
  const code = new URLSearchParams(String(init.body)).get('code');
  const claims = { iss: 'https://accounts.google.com', aud: GOOGLE.HQ_GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, email: code === 'josh' ? 'josh@dulcy.io' : 'alex@dulcy.io' };
  return new Response(JSON.stringify({ id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y` }), { status: 200 });
}) as typeof fetch;
function cfg(env: Record<string, string>): Config {
  return { ...loadConfig({ ENGINE_SECRET: SECRET, DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ...env } as NodeJS.ProcessEnv), airtableApiKey: undefined };
}
type Res = { status: number; body: any; text: string; headers: http.IncomingHttpHeaders };
function call(port: number, method: string, p: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host, ...(o.cookie ? { cookie: o.cookie } : {}), ...(data ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { origin: `https://${host}` } : {}), ...(o.headers ?? {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
const cookies = (r: Res) => ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]);
const session = (r: Res) => cookies(r).find((c) => c.startsWith('__Host-hq_session=') && c.length > '__Host-hq_session='.length) ?? '';
const passwordLogin = async (port: number, email: string, password: string) => session(await call(port, 'POST', '/hq/api/auth/login', { body: { email, password } }));
async function googleLogin(port: number, who: 'alex' | 'josh'): Promise<string> {
  const start = await call(port, 'GET', '/hq/api/auth/google/start');
  assert.equal(start.status, 302);
  const state = new URL(String(start.headers.location)).searchParams.get('state')!;
  const done = await call(port, 'GET', `/hq/api/auth/google/callback?code=${who}&state=${state}`, { cookie: cookies(start)[0] });
  assert.equal(done.status, 302);
  return session(done);
}

let db: Db; let webDir = '';
const servers: http.Server[] = [];
let portOff = 0; let portOn = 0; let portNoGoogle = 0;
const listen = async (s: http.Server) => { servers.push(s); await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r())); return (s.address() as AddressInfo).port; };
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-money-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  fs.writeFileSync(path.join(webDir, 'portal.html'), '<!doctype html><title>Portal</title>');
  const deps = { at: at as any, fetchImpl: fakeGoogle, webDir };
  portOff = await listen(createServer(db, cfg(GOOGLE), deps));
  portOn = await listen(createServer(db, cfg({ ...GOOGLE, MONEY_REQUIRES_GOOGLE: 'on' }), deps));
  portNoGoogle = await listen(createServer(db, cfg({ MONEY_REQUIRES_GOOGLE: 'on' }), deps));
});
after(async () => { if (!skip) { for (const s of servers) s.close(); await db.end(); fs.rmSync(webDir, { recursive: true, force: true }); } });
beforeEach(async () => {
  if (skip) return;
  _resetPlaidCache();
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_plaid_items RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', 'josh long password 1', 'Josh');
});

test('the session row records how it was made: password or google', { skip }, async () => {
  assert.ok(await passwordLogin(portOn, 'alex@dulcy.io', PW));
  assert.ok(await googleLogin(portOn, 'alex'));
  const rows = (await db.query(`SELECT login_method FROM hq_sessions ORDER BY created_at, login_method`)).rows.map((r) => r.login_method).sort();
  assert.deepEqual(rows, ['google', 'password']);
  await assert.rejects(db.query(`INSERT INTO hq_sessions (id_hash, user_id, expires_at, login_method) VALUES ('x', 1, now(), 'magic')`), 'only password or google');
});

test('flag off (default): a password session sees money as before', { skip }, async () => {
  const c = await passwordLogin(portOff, 'alex@dulcy.io', PW);
  const g = await call(portOff, 'GET', '/hq/api/finances/personal', { cookie: c });
  assert.equal(g.status, 200, g.text);
  const me = await call(portOff, 'GET', '/hq/api/me', { cookie: c });
  assert.equal(me.body.moneyLock, undefined);
  // Sales passes the money gate (it then needs Airtable, which this test server does not have).
  assert.notEqual((await call(portOff, 'GET', '/hq/api/sales', { cookie: c })).body.error, MONEY_GOOGLE_ERROR);
});

test('flag on: a password session is refused on every money route with a clear 403; the rest of HQ works', { skip }, async () => {
  const c = await passwordLogin(portOn, 'alex@dulcy.io', PW);
  assert.ok(c);
  for (const [m, p, body] of [['GET', '/hq/api/finances'], ['GET', '/hq/api/finances/personal'], ['POST', '/hq/api/finances/personal/link-token', {}],
    ['POST', '/hq/api/finances/expenses', { block: 'company' }], ['GET', '/hq/api/finances/invoices/abc'], ['GET', '/hq/api/clients/numbers'],
    ['GET', '/hq/api/clients/finance'], ['GET', '/hq/api/clients/profit'], ['GET', '/hq/api/sales'], ['GET', '/hq/api/sales/insights'],
    ['GET', '/hq/api/deliverability/costs'], ['POST', '/hq/api/deliverability/buy', {}]] as [string, string, unknown?][]) {
    const r = await call(portOn, m, p, { cookie: c, body });
    assert.equal(r.status, 403, `${m} ${p}: ${r.text}`);
    assert.deepEqual(r.body, { error: MONEY_GOOGLE_ERROR, moneyLock: 'google' }, p);
  }
  const me = await call(portOn, 'GET', '/hq/api/me', { cookie: c });
  assert.equal(me.status, 200);
  assert.deepEqual([me.body.user.role, me.body.moneyLock, me.body.google], ['owner', 'google', true], 'the page knows to show the Google card');
  assert.equal((await call(portOn, 'GET', '/hq/api/push/settings', { cookie: c })).status, 200, 'non-money routes are not gated');
});

test('flag on: a Google session sees money', { skip }, async () => {
  const c = await googleLogin(portOn, 'alex');
  assert.ok(c);
  const g = await call(portOn, 'GET', '/hq/api/finances/personal', { cookie: c });
  assert.equal(g.status, 200, g.text);
  const me = await call(portOn, 'GET', '/hq/api/me', { cookie: c });
  assert.equal(me.body.moneyLock, undefined);
  assert.notEqual((await call(portOn, 'GET', '/hq/api/sales', { cookie: c })).body.error, MONEY_GOOGLE_ERROR);
  // "View as member" from a Google session: the member's 403, never the Google one.
  const v = await call(portOn, 'GET', '/hq/api/finances/personal', { cookie: c, headers: { 'x-hq-view': 'member' } });
  assert.deepEqual([v.status, v.body.error], [403, 'only the owner sees money']);
});

test('flag on: members keep their own 403 (Google or password), never the Google message', { skip }, async () => {
  for (const c of [await passwordLogin(portOn, 'josh@dulcy.io', 'josh long password 1'), await googleLogin(portOn, 'josh')]) {
    const r = await call(portOn, 'GET', '/hq/api/finances/personal', { cookie: c });
    assert.deepEqual([r.status, r.body.error], [403, 'only the owner sees money']);
    assert.equal((await call(portOn, 'GET', '/hq/api/me', { cookie: c })).body.moneyLock, undefined);
  }
});

test('flag on, Google sign-in not set up: fail closed, and the page is told Google is not set up', { skip }, async () => {
  const c = await passwordLogin(portNoGoogle, 'alex@dulcy.io', PW);
  const r = await call(portNoGoogle, 'GET', '/hq/api/finances/personal', { cookie: c });
  assert.deepEqual([r.status, r.body], [403, { error: MONEY_GOOGLE_ERROR, moneyLock: 'google-off' }]);
  const me = await call(portNoGoogle, 'GET', '/hq/api/me', { cookie: c });
  assert.deepEqual([me.body.moneyLock, me.body.google], ['google-off', false]);
  // A Google session made earlier (before Google was switched off) is locked too.
  const id = (await db.query(`SELECT id_hash FROM hq_sessions LIMIT 1`)).rows[0].id_hash;
  await db.query(`UPDATE hq_sessions SET login_method='google' WHERE id_hash=$1`, [id]);
  assert.equal((await call(portNoGoogle, 'GET', '/hq/api/finances/personal', { cookie: c })).body.moneyLock, 'google-off');
});
