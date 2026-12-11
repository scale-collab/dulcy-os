// AI spend (Alex 2026-12-04): every Claude call recorded by agent and job; Ledger's weekly report shows the totals.
// OpenAI too (Alex 2026-12-11): every OpenAI call recorded the same way, Claude vs OpenAI split, one daily alert.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { costOf, priceOf, providerOf, summarizeAiSpend, aiSpendLines, aiSpend, aiUsageSink, aiAlertText, checkAiSpendAlert, aiSpendToday } from '../src/hq/aiSpend.js';
import { createOpenAIClient, setOpenAiUsageSink, openAiUsageOf, responseToolCounts, type OpenAIUsageRecord } from '../src/providers/openai.js';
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
  assert.match(lines[0], /^\*AI \(Claude \+ OpenAI APIs\):\* this week \$6\.10 · month so far \$14 · about \$\d+ by month end \(tracking since Dec 5\)$/);
  assert.equal(lines[1], 'Month so far: Claude $14 · OpenAI $0.00');
  assert.deepEqual(lines.slice(2, 6), ['By agent (month):', 'Atlas $8.00', 'Echo $6.00', 'Cole $0.10']);
  assert.deepEqual(lines.slice(6, 8), ['Biggest jobs:', 'Atlas campaign plans $8.00']);
  assert.deepEqual(aiSpendLines(undefined), []);
});

test('Ledger report carries the AI spend section', () => {
  const now = new Date('2026-12-12T14:00:00Z');
  const ai = summarizeAiSpend([{ agent: 'Echo', job: 'reply drafts', model: 'claude-sonnet-5-5', input: 1e6, output: 0, cache_read: 0, cache_write: 0, searches: 0, in_week: true }], now, null);
  const r = writeLedgerReport({ now, errors: [], ai });
  assert.match(r, /\*AI \(Claude \+ OpenAI APIs\):\* this week \$2\.00 · month so far \$2\.00/);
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
after(async () => { setUsageSink(null); setOpenAiUsageSink(null); if (server) server.close(); if (db) await db.end(); });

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

// ---------- OpenAI (Alex 2026-12-11) ----------
test('OpenAI prices: every model priced (estimates, never 0); luna = 5.6; unknown OpenAI = gpt-5.6, unknown Claude = Opus', () => {
  for (const m of ['gpt-5.6', 'gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-image-2', 'gpt-4o-mini-tts', 'gpt-4o-mini-transcribe']) {
    assert.ok(costOf(m, { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 }) > 0, m);
  }
  assert.deepEqual(priceOf('gpt-5.6-luna'), priceOf('gpt-5.6'));
  assert.deepEqual(priceOf('gpt-9-experimental'), priceOf('gpt-5.6'));
  assert.deepEqual(priceOf('gpt-5.4-mini-2026-01-01'), priceOf('gpt-5.4-mini'));
  assert.notDeepEqual(priceOf('gpt-5.4-mini'), priceOf('gpt-5.6'));
  assert.deepEqual(priceOf('claude-new-thing'), priceOf('claude-opus-5-5'));
  assert.equal(providerOf('claude-sonnet-5-5'), 'Claude');
  assert.equal(providerOf('gpt-image-2'), 'OpenAI');
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.ok(costOf('gpt-image-2', zero, 0, { images: 2 }) > 0, 'images cost money');
  assert.equal(costOf('gpt-image-2', zero, 0, { images: 2 }), 2 * costOf('gpt-image-2', zero, 0, { images: 1 }));
  assert.ok(costOf('gpt-4o-mini-tts', zero, 0, { characters: 1000 }) > 0, 'characters cost money');
  assert.ok(costOf('gpt-4o-mini-transcribe', zero, 0, { seconds: 60 }) > 0, 'seconds cost money when no tokens came back');
  // With token counts, transcription is priced by tokens only (seconds not counted twice).
  const tok = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 };
  assert.equal(costOf('gpt-4o-mini-transcribe', tok, 0, { seconds: 60 }), costOf('gpt-4o-mini-transcribe', tok));
});

test('OpenAI usage blocks: chat and Responses shapes; cached input split out; tool items counted', () => {
  assert.deepEqual(openAiUsageOf({ prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 } }), { input: 1000, output: 300, cacheRead: 200, cacheWrite: 0 });
  assert.deepEqual(openAiUsageOf({ input_tokens: 50, output_tokens: 7 }), { input: 50, output: 7, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(openAiUsageOf(undefined), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(responseToolCounts({ output: [{ type: 'web_search_call' }, { type: 'image_generation_call' }, { type: 'image_generation_call' }, { type: 'message' }] }), { images: 2, webSearches: 1 });
});

const fakeOpenAi = (calls: string[]) => (async (u: any, init: any) => {
  const path = new URL(String(u)).pathname; calls.push(path);
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
  if (path === '/v1/chat/completions') {
    const model = JSON.parse(init.body).model;
    return json({ model, choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 1100, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 100 } } });
  }
  if (path === '/v1/responses') return json({ model: 'gpt-5.6', output: [{ type: 'web_search_call' }, { type: 'image_generation_call', result: 'aW1n' }, { type: 'message', content: [] }], usage: { input_tokens: 500, output_tokens: 60 } });
  if (path === '/v1/audio/transcriptions') return json({ text: 'hello there', duration: 12.5, usage: { type: 'tokens', input_tokens: 90, output_tokens: 4 } });
  if (path === '/v1/audio/speech') return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  return new Response('nope', { status: 404 });
}) as unknown as typeof fetch;

test('every OpenAI call is recorded (chat, json, Responses images + searches, speech to text, text to speech); untagged = "other"', async () => {
  const seen: OpenAIUsageRecord[] = [];
  setOpenAiUsageSink((r) => { seen.push(r); });
  const calls: string[] = [];
  const ai = createOpenAIClient({ apiKey: 'test-key', model: 'gpt-5.6', baseUrl: 'http://openai.test', fetchImpl: fakeOpenAi(calls), tag: { agent: 'Sienna', job: 'story' } });
  assert.equal(await ai.text('hi', 'gpt-5.4-mini'), '{"ok":true}');
  assert.deepEqual(await ai.json('sys', 'user'), { ok: true });
  await ai.responses({ model: 'gpt-5.6', input: 'x' }, 10_000, 'story photo check');
  const heard = await ai.transcribe(new Uint8Array([1]), 'a.webm', 'audio/webm', 'gpt-4o-mini-transcribe');
  assert.equal(heard.text, 'hello there');
  assert.deepEqual([...(await ai.speech('Twelve chars', 'gpt-4o-mini-tts', 'alloy'))], [1, 2, 3]);
  await createOpenAIClient({ apiKey: 'test-key', model: 'gpt-5.6', baseUrl: 'http://openai.test', fetchImpl: fakeOpenAi(calls) }).text('hi');
  setOpenAiUsageSink(null);
  assert.deepEqual(seen.map((r) => [r.agent, r.job, r.model]), [
    ['Sienna', 'story', 'gpt-5.4-mini'], ['Sienna', 'story', 'gpt-5.6'], ['Sienna', 'story photo check', 'gpt-5.6'],
    ['Sienna', 'story (speech to text)', 'gpt-4o-mini-transcribe'], ['Sienna', 'story (text to speech)', 'gpt-4o-mini-tts'], ['other', 'other', 'gpt-5.6'],
  ]);
  assert.deepEqual(seen[0].usage, { input: 1000, output: 40, cacheRead: 100, cacheWrite: 0 });
  assert.deepEqual([seen[2].images, seen[2].webSearches, seen[2].usage.input], [1, 1, 500]);
  assert.equal(seen[3].seconds, 12.5);
  assert.equal(seen[4].characters, 'Twelve chars'.length);
});

test('a broken usage recorder never breaks the OpenAI call', async () => {
  setOpenAiUsageSink(() => { throw new Error('db down'); });
  const ai = createOpenAIClient({ apiKey: 'test-key', model: 'gpt-5.6', baseUrl: 'http://openai.test', fetchImpl: fakeOpenAi([]) });
  assert.equal(await ai.text('hi'), '{"ok":true}');
  setOpenAiUsageSink(async () => { throw new Error('db down'); });
  assert.deepEqual(await ai.json('s', 'u'), { ok: true });
  setOpenAiUsageSink(null);
});

test('spend split: Claude vs OpenAI in the summary and the report lines', () => {
  const now = new Date('2026-12-11T17:00:00Z');
  const s = summarizeAiSpend([
    { agent: 'Echo', job: 'reply drafts', model: 'claude-sonnet-5-5', input: 1e6, output: 0, cache_read: 0, cache_write: 0, searches: 0, in_week: true }, // $2
    { agent: 'Sienna', job: 'thumbnail', model: 'gpt-image-2', input: 0, output: 0, cache_read: 0, cache_write: 0, searches: 0, images: 4, in_week: true },
  ], now, null);
  const openai = s.byProvider.find((p) => p.provider === 'OpenAI')!.month;
  assert.equal(s.byProvider.find((p) => p.provider === 'Claude')!.month, 2);
  assert.ok(openai > 0);
  assert.ok(Math.abs(s.month - (2 + openai)) < 1e-9);
  assert.match(aiSpendLines(s)[1], /^Month so far: Claude \$2\.00 · OpenAI \$\d/);
});

test('daily alert text: total, provider split, top agents and jobs', () => {
  const t = aiAlertText({ day: '2026-12-11', total: 52.5, byProvider: [{ provider: 'Claude', usd: 12.5 }, { provider: 'OpenAI', usd: 40 }], byAgent: [{ agent: 'Sienna', usd: 40 }, { agent: 'Atlas', usd: 12.5 }], byJob: [{ agent: 'Sienna', job: 'thumbnail', usd: 40 }] }, 40);
  assert.equal(t.title, 'AI spend today is $53, over the $40 alert (Dec 11 ET)');
  assert.match(t.body, /Claude \$13 · OpenAI \$40/);
  assert.match(t.body, /Top agents:\nSienna \$40\nAtlas \$13\nTop jobs:\nSienna thumbnail \$40/);
});

test('OpenAI rows land in ai_usage (images, seconds, characters) and the daily alert posts once per ET day', { skip }, async () => {
  await db.query('DELETE FROM ai_usage');
  await db.query(`DELETE FROM hq_reports WHERE kind='ai_spend_alert'`);
  const sink = aiUsageSink(db);
  const at = (iso: string) => db.query(`UPDATE ai_usage SET at=$1 WHERE id=(SELECT max(id) FROM ai_usage)`, [iso]);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  await sink({ agent: 'Sienna', job: 'thumbnail', model: 'gpt-image-2', usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }, webSearches: 0, images: 3 } as any);
  await at('2026-12-11T15:00:00Z');
  await sink({ agent: 'HQ voice', job: 'HQ talk (speech to text)', model: 'gpt-4o-mini-transcribe', usage: zero, webSearches: 0, seconds: 30 } as any);
  await at('2026-12-11T15:05:00Z');
  await sink({ agent: 'HQ voice', job: 'HQ talk (text to speech)', model: 'gpt-4o-mini-tts', usage: zero, webSearches: 0, characters: 500 } as any);
  await at('2026-12-11T15:06:00Z');
  const row = (await db.query(`SELECT images, audio_seconds, characters FROM ai_usage WHERE model='gpt-image-2'`)).rows[0];
  assert.deepEqual(row, { images: 3, audio_seconds: 0, characters: 0 });
  const now = new Date('2026-12-11T20:00:00Z'); // 3pm ET
  const day = await aiSpendToday(db, now);
  assert.ok(day.total > 0);
  assert.equal(day.byAgent[0].agent, 'Sienna');
  // Under the limit: nothing posted.
  assert.deepEqual((await checkAiSpendAlert(db, { aiSpendAlertUsd: 1000 }, now)).sent, false);
  // Off at 0.
  assert.deepEqual(await checkAiSpendAlert(db, { aiSpendAlertUsd: 0 }, now), { sent: false, total: 0, limit: 0 });
  // Over: one report, then never again the same ET day.
  const first = await checkAiSpendAlert(db, { aiSpendAlertUsd: 0.01 }, now);
  assert.equal(first.sent, true);
  assert.equal((await checkAiSpendAlert(db, { aiSpendAlertUsd: 0.01 }, new Date('2026-12-11T23:00:00Z'))).sent, false);
  const reps = (await db.query(`SELECT agent, kind, urgent, title, body FROM hq_reports WHERE kind='ai_spend_alert'`)).rows;
  assert.equal(reps.length, 1);
  assert.equal(reps[0].agent, 'Ledger');
  assert.equal(reps[0].urgent, true);
  assert.match(reps[0].title, /^AI spend today is \$\d/);
  assert.match(reps[0].body, /Top agents:\nSienna/);
  // Next ET day (Dec 12 after midnight ET = 05:00 UTC) with new spend: one more.
  await sink({ agent: 'Sienna', job: 'thumbnail', model: 'gpt-image-2', usage: zero, webSearches: 0, images: 1 } as any);
  await at('2026-12-12T06:00:00Z');
  assert.equal((await checkAiSpendAlert(db, { aiSpendAlertUsd: 0.01 }, new Date('2026-12-12T07:00:00Z'))).sent, true);
  // Spend recorded via the month report shows OpenAI too.
  const s = await aiSpend(db, new Date('2026-12-12T07:00:00Z'));
  assert.ok(s.byProvider.find((p) => p.provider === 'OpenAI')!.month > 0);
  await db.query(`DELETE FROM hq_reports WHERE kind='ai_spend_alert'`);
});
