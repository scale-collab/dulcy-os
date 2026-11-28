// QA scrub 11/28 (HQ used in a browser on a private test server): engine-side bugs found and fixed.
//   - ?limit= on /hq/api/reports and /hq/api/team/conversations went straight into a SQL LIMIT:
//     "2.5" or "-5" answered 500. Now a whole number from 1 to the cap, else the default.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { limitParam } from '../src/hq/server.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'qa scrub password 11/28';
let db: Db; let server: http.Server; let port = 0; let webDir = '';

test('limitParam: a whole number from 1 to the cap, else the default', () => {
  assert.equal(limitParam(null, 20, 50), 20);
  assert.equal(limitParam('', 20, 50), 20);
  assert.equal(limitParam('abc', 20, 50), 20);
  assert.equal(limitParam('-5', 20, 50), 20);
  assert.equal(limitParam('0', 20, 50), 20);
  assert.equal(limitParam('2.5', 20, 50), 2);
  assert.equal(limitParam('7', 20, 50), 7);
  assert.equal(limitParam('999', 20, 50), 50);
  assert.equal(limitParam('Infinity', 20, 50), 20);
});

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqweb-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url!, HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined };
  server = createServer(db, cfg, { webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts RESTART IDENTITY CASCADE');
  await upsertUser(db, 'qa-owner@example.com', 'owner', PW, 'Alex');
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });

function call(method: string, p: string, cookie = '', body?: unknown): Promise<{ status: number; body: any; cookie: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) } }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => {
        const c = ([] as string[]).concat(res.headers['set-cookie'] ?? []).map((x) => x.split(';')[0]).find((x) => x.startsWith('__Host-hq_session=')) ?? '';
        let b: any = null; try { b = JSON.parse(t); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: b, cookie: c });
      });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('?limit= with a fraction, a negative or text never answers 500 (reports, agent conversations)', { skip }, async () => {
  const { cookie } = await call('POST', '/hq/api/auth/login', '', { email: 'qa-owner@example.com', password: PW });
  assert.ok(cookie);
  for (const q of ['2.5', '-5', '0', 'abc', '1e9']) {
    const r = await call('GET', `/hq/api/reports?limit=${q}`, cookie);
    assert.equal(r.status, 200, `reports limit=${q}: ${JSON.stringify(r.body)}`);
    assert.ok(Array.isArray(r.body.reports));
    const t = await call('GET', `/hq/api/team/conversations?limit=${q}`, cookie);
    assert.equal(t.status, 200, `conversations limit=${q}: ${JSON.stringify(t.body)}`);
  }
});
