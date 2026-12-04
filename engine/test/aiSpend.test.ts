// AI spend (Alex 2026-12-04): every Claude call recorded by agent and job; Ledger's weekly report shows the totals.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { costOf, priceOf, summarizeAiSpend, aiSpendLines, aiSpend, aiUsageSink } from '../src/hq/aiSpend.js';
import { createClaude, setUsageSink, type UsageRecord } from '../src/providers/claude.js';
import { writeLedgerReport } from '../src/agents/ledger.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

test('prices: Opus $4/$20, Sonnet $2/$10, Haiku $0.10/$0.50 per 1M; 1-hour cache writes at 2× input; unknown = Opus', () => {
  assert.equal(costOf('claude-opus-5-5', { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 }), 24);
  assert.equal(costOf('claude-sonnet-5-5', { input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 1e6 }), 2 + 0.1 + 4);
  assert.equal(Math.round(costOf('claude-haiku-5-5', { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 }) * 100) / 100, 0.6);
  assert.equal(costOf('claude-sonnet-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 3), 0.03);
  assert.deepEqual(priceOf('claude-opus-5'), priceOf('claude-opus-5-5'));
  assert.deepEqual(priceOf('claude-haiku-5-5-20261201'), priceOf('claude-haiku-5-5'));
});

test('summary: week and month, month-end estimate from the daily rate, biggest agent first', () => {
  const now = new Date('2026-12-11T17:00:00Z'); // Fri Dec 11, noon ET
  const row = (agent: string, job: string, model: string, input: number, in_week: boolean) => ({ agent, job, model, input, output: 0, cache_read: 0, cache_write: 0, searches: 0, in_week });
  const s = summarizeAiSpend([
    row('Echo', 'reply drafts', 'claude-sonnet-5-5', 3e6, true), // $6
    row('Atlas', 'campaign plans', 'claude-opus-5-5', 2e6, false), // $8
    row('Cole', 'Gmail sorting', 'claude-haiku-5-5', 1e6, true), // $0.10
  ], now, new Date('2026-12-05T10:00:00Z'));
  assert.equal(Math.round(s.month * 100) / 100, 14.1);
  assert.equal(Math.round(s.week * 100) / 100, 6.1);
  assert.equal(s.byAgent[0].agent, 'Atlas');
  assert.ok(s.since, 'tracking started mid-month');
  assert.ok(s.monthEnd! > 14.1 && s.monthEnd! < 100);
  const lines = aiSpendLines(s);
  assert.match(lines[0], /^\*AI \(Claude API\):\* this week \$6\.10 · month so far \$14 · about \$\d+ by month end \(tracking since Dec 5\)$/);
  assert.deepEqual(lines.slice(1, 5), ['By agent (month):', 'Atlas $8.00', 'Echo $6.00', 'Cole $0.10']);
  assert.deepEqual(lines.slice(5, 7), ['Biggest jobs:', 'Atlas campaign plans $8.00']);
  assert.deepEqual(aiSpendLines(undefined), []);
});

test('Ledger report carries the AI spend section', () => {
  const now = new Date('2026-12-12T14:00:00Z');
  const ai = summarizeAiSpend([{ agent: 'Echo', job: 'reply drafts', model: 'claude-sonnet-5-5', input: 1e6, output: 0, cache_read: 0, cache_write: 0, searches: 0, in_week: true }], now, null);
  const r = writeLedgerReport({ now, errors: [], ai });
  assert.match(r, /\*AI \(Claude API\):\* this week \$2\.00 · month so far \$2\.00/);
  assert.match(r, /By agent \(month\):\nEcho \$2\.00\n/);
});

let db: Db; let server: http.Server; let base = '';
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  await db.query('DELETE FROM ai_usage');
  server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const j = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: '{"ok":true}' }], stop_reason: 'end_turn', stop_details: null,
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { setUsageSink(null); if (server) server.close(); if (db) await db.end(); });

test('every call is recorded with its agent, job and model (tokens only); untagged calls are "other"', { skip }, async () => {
  const seen: UsageRecord[] = [];
  const sink = aiUsageSink(db);
  setUsageSink(async (r) => { seen.push(r); await sink(r); });
  const tagged = createClaude({ tag: { agent: 'Atlas', job: 'Slack watch' }, apiKey: 'k', model: 'claude-sonnet-5-5', baseURL: base });
  await tagged.structured(z.object({ ok: z.boolean() }), ['rules'], '', 'hi', 'low');
  await createClaude({ apiKey: 'k', model: 'claude-haiku-5-5', baseURL: base }).structured(z.object({ ok: z.boolean() }), ['rules'], '', 'hi', 'low');
  setUsageSink(null);
  assert.deepEqual(seen.map((r) => [r.agent, r.job, r.model]), [['Atlas', 'Slack watch', 'claude-sonnet-5-5'], ['other', 'other', 'claude-haiku-5-5']]);
  const rows = (await db.query('SELECT agent, job, model, input_tokens, output_tokens, cache_read_tokens FROM ai_usage ORDER BY id')).rows;
  assert.deepEqual(rows[0], { agent: 'Atlas', job: 'Slack watch', model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 5000 });
  const s = await aiSpend(db);
  assert.equal(s.byAgent[0].agent, 'Atlas');
  assert.ok(s.week > 0 && Math.abs(s.week - s.month) < 1e-9);
});
