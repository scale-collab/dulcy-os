// HQ chat: Make read-only tools (Alex 2026-12-11: HQ chat had no Make connection, so "where do we use GPT 5?" missed
// Make). GET only, Token auth, team id, secrets redacted, "not connected" without a token. Fake data only; no live calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { MAKE_NOT_CONNECTED, MAKE_TOOLS, MAKE_RETRIES, _setChatMakeFetch, _setMakeSleep, flatModules, logStatus, makeExecutions, makeScenarios } from '../src/hq/chatMake.js';
import { SERVICES } from '../src/hq/connected.js';
import { INVESTIGATE_RULE, VOICE_MAX_ROUNDS, turnLimits } from '../src/hq/chat.js';

const C = { makeApiToken: 'make-test-token', makeBaseUrl: 'https://make.test/api/v2', makeTeamId: '12345' };
const SCENARIOS = [
  { id: 101, name: 'Lead Router', isActive: true, isPaused: false, lastEdit: '2026-12-01T10:00:00Z', usedPackages: ['openai-gpt-3', 'airtable'] },
  { id: 102, name: 'Old Sync', isActive: false, isPaused: false, usedPackages: ['openai-gpt-3'] },
  { id: 103, name: 'Paused Writer', isActive: true, isPaused: true, usedPackages: ['openai-gpt-3'] },
];
const BLUEPRINTS: Record<string, unknown> = {
  101: { name: 'Lead Router', flow: [
    { id: 1, module: 'gateway:CustomWebHook', parameters: { hook: 55 } },
    { id: 2, module: 'builtin:BasicRouter', routes: [
      { flow: [{ id: 3, module: 'openai-gpt-3:CreateCompletion', mapper: { model: 'gpt-5', messages: [{ role: 'user', content: 'Summarize {{1.text}}' }] }, metadata: { designer: { name: 'Summarize' } } }] },
      { flow: [{ id: 4, module: 'http:ActionSendData', mapper: { url: 'https://api.example.test/v1', headers: [{ name: 'Authorization', value: 'Bearer sk-live-ABCDEFGHIJKLMNOPQRS' }], apiKey: 'fake-make-key-1' } }] },
    ] },
  ] },
  102: { name: 'Old Sync', flow: [{ id: 1, module: 'openai-gpt-3:CreateCompletion', mapper: { model: 'gpt-5' } }] },
  103: { name: 'Paused Writer', flow: [{ id: 1, module: 'openai-gpt-3:CreateCompletion', mapper: { model: 'gpt-5.6' } }] },
};

function fakeMake(calls: string[]) {
  return (async (u: string, init: any) => {
    const x = new URL(u);
    calls.push(`${init?.method ?? 'GET'} ${x.pathname}${x.search}`);
    assert.equal(init?.headers?.authorization, 'Token make-test-token');
    if (x.pathname === '/api/v2/scenarios') {
      assert.equal(x.searchParams.get('teamId'), '12345');
      return new Response(JSON.stringify({ scenarios: x.searchParams.get('pg[offset]') === '0' ? SCENARIOS : [], pg: { limit: 100 } }));
    }
    const bp = /^\/api\/v2\/scenarios\/(\d+)\/blueprint$/.exec(x.pathname);
    if (bp) return BLUEPRINTS[bp[1]] ? new Response(JSON.stringify({ code: 'OK', response: { blueprint: BLUEPRINTS[bp[1]], scheduling: { type: 'indefinitely' } } })) : new Response('{}', { status: 404 });
    if (x.pathname === '/api/v2/scenarios/101/logs') return new Response(JSON.stringify({ scenarioLogs: [
      { id: 'a1', status: 1, timestamp: '2026-12-10T10:00:00Z', duration: 900, operations: 4 },
      { id: 'a2', status: 3, timestamp: '2026-12-09T10:00:00Z', duration: 300, operations: 1, error: { message: 'HTTP 401: token=abc123secretvalue rejected' } },
      { id: 'a3', status: 2, timestamp: '2026-12-11T10:00:00Z', duration: 500, operations: 2 },
      { id: 'a4', status: 3, timestamp: '2026-12-11T09:00:00Z', duration: 200, operations: 1, error: 'Module 3 failed' },
    ] }));
    return new Response('{}', { status: 404 });
  }) as any;
}

test('config: Make settings and the one runaway guard (HQ_CHAT_MAX_ROUNDS 40, env-overridable)', () => {
  const base = { ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv;
  const d = loadConfig(base);
  assert.equal(d.makeApiToken, ''); assert.equal(d.makeBaseUrl, 'https://us1.make.com/api/v2'); assert.equal(d.makeTeamId, '629049');
  assert.equal(d.hqChatMaxRounds, 40);
  const o = loadConfig({ ...base, MAKE_API_TOKEN: ' tok ', MAKE_BASE_URL: 'https://eu2.make.com/api/v2/', MAKE_TEAM_ID: '777', HQ_CHAT_MAX_ROUNDS: '25' });
  assert.equal(o.makeApiToken, 'tok'); assert.equal(o.makeBaseUrl, 'https://eu2.make.com/api/v2'); assert.equal(o.makeTeamId, '777');
  assert.equal(o.hqChatMaxRounds, 25);
});

test('turn limits (pure): 40 rounds for everyone and every surface; voice keeps its quick 4; strong model for the owner (typed and phone)', () => {
  const cfg = { hqChatMaxRounds: 40 };
  assert.deepEqual(turnLimits(cfg, 'owner', {}), { strong: true, maxRounds: 40 });
  assert.deepEqual(turnLimits(cfg, 'owner', { phone: 'PHONE CALL' }), { strong: true, maxRounds: 40 }, 'phone: was 2 rounds on the light model');
  assert.deepEqual(turnLimits(cfg, 'member', {}), { strong: false, maxRounds: 40 }, 'team members: was 4');
  assert.deepEqual(turnLimits(cfg, 'owner', { voice: true }), { strong: false, maxRounds: VOICE_MAX_ROUNDS });
  assert.equal(VOICE_MAX_ROUNDS, 4);
  assert.equal(turnLimits({ hqChatMaxRounds: 2 }, 'owner', { voice: true }).maxRounds, 2, 'a lower guard still wins');
  assert.match(INVESTIGATE_RULE, /n8n_scan/); assert.match(INVESTIGATE_RULE, /make_scenarios/); assert.match(INVESTIGATE_RULE, /FIRST line/);
});

test('make tools: not connected without MAKE_API_TOKEN (an answer, not a crash), and nothing is called', async () => {
  const calls: string[] = [];
  _setChatMakeFetch(fakeMake(calls));
  const off = { ...C, makeApiToken: '' };
  for (const r of [await makeScenarios(off, {}), await makeScenarios(off, { search: 'gpt-5' }), await makeExecutions(off, { scenario_id: '101' })]) {
    assert.equal((r.data as any).message, MAKE_NOT_CONNECTED);
    assert.equal((r.data as any).connected, false);
  }
  assert.equal(MAKE_NOT_CONNECTED, 'Make is not connected: add MAKE_API_TOKEN on the server');
  assert.deepEqual(calls, []);
  _setChatMakeFetch(undefined);
});

test('make_scenarios: list with status, one blueprint with its modules, search inside every blueprint; GET only, secrets redacted', async () => {
  const calls: string[] = [];
  _setChatMakeFetch(fakeMake(calls));
  const list = await makeScenarios(C, {});
  assert.deepEqual((list.data as any).scenarios.map((s: any) => [s.id, s.name, s.status]), [['101', 'Lead Router', 'active'], ['102', 'Old Sync', 'inactive'], ['103', 'Paused Writer', 'paused']]);
  assert.match(list.note, /3 scenarios \(1 active, 1 inactive, 1 paused\)/);

  const one = await makeScenarios(C, { scenario_id: '101' });
  const mods = (one.data as any).modules;
  assert.deepEqual(mods.map((m: any) => [m.id, m.app]), [[1, 'gateway:CustomWebHook'], [2, 'builtin:BasicRouter'], [3, 'openai-gpt-3:CreateCompletion'], [4, 'http:ActionSendData']], 'router routes included');
  assert.equal(mods[2].mapper.model, 'gpt-5');

  const hit = await makeScenarios(C, { search: 'gpt-5' });
  const d = hit.data as any;
  assert.deepEqual(d.hits.map((h: any) => [h.scenario, h.id, h.status, h.module_id, h.app, h.where]), [
    ['Lead Router', '101', 'active', 3, 'openai-gpt-3:CreateCompletion', 'settings'],
    ['Paused Writer', '103', 'paused', 1, 'openai-gpt-3:CreateCompletion', 'settings'],
  ], 'active scenarios only by default (the inactive one is not read)');
  assert.equal(d.scenarios_scanned, 2); assert.equal(d.hits_total, 2);
  assert.ok(d.hits.every((h: any) => /gpt-5/.test(h.snippet) && h.snippet.length <= 130));
  assert.ok(!calls.some((c) => c.includes('/scenarios/102/')), 'inactive blueprint not fetched');
  assert.deepEqual(((await makeScenarios(C, { search: '/gpt-5\\.\\d/' })).data as any).hits.map((h: any) => h.id), ['103'], 'regex');
  const every = (await makeScenarios(C, { search: 'gpt-5', active_only: false })).data as any;
  assert.deepEqual(every.hits.map((h: any) => h.id), ['101', '102', '103']);
  assert.deepEqual(((await makeScenarios(C, { search: 'summarize' })).data as any).hits.map((h: any) => [h.module_id, h.where]), [[3, 'module']], 'the module label counts');
  assert.deepEqual(((await makeScenarios(C, { search: 'router' })).data as any).hits.map((h: any) => h.where), ['scenario name', 'module']);

  const all = JSON.stringify([one, hit, every, await makeScenarios(C, { search: 'example.test' })]);
  assert.ok(!/sk-live-ABCDEF|fake-make-key-1/.test(all), 'secrets never shown');
  assert.match(all, /example\.test/);
  assert.ok(calls.length > 0 && calls.every((c) => c.startsWith('GET ')), calls.join());
  _setChatMakeFetch(undefined);
});

test('make_executions: recent runs, errors first, error text redacted; GET only', async () => {
  const calls: string[] = [];
  _setChatMakeFetch(fakeMake(calls));
  const r = await makeExecutions(C, { scenario_id: '101', limit: 10 });
  const d = r.data as any;
  assert.deepEqual(d.runs.map((x: any) => [x.id, x.status]), [['a4', 'error'], ['a2', 'error'], ['a3', 'warning'], ['a1', 'success']]);
  assert.equal(d.errors, 2);
  assert.match(r.note, /4 recent runs, 2 errors/);
  assert.ok(!/abc123secretvalue/.test(JSON.stringify(r)));
  assert.equal(d.runs[0].error, 'Module 3 failed');
  assert.deepEqual(calls, ['GET /api/v2/scenarios/101/logs?pg%5Blimit%5D=10&pg%5BsortDir%5D=desc']);
  await assert.rejects(makeExecutions(C, {}), /scenario_id/);
  await assert.rejects(makeScenarios(C, { scenario_id: '999' }), /HTTP 404/);
  _setChatMakeFetch(undefined);
});

test('make (pure): log status, flat modules; tools are read-only; Make is in the connected systems, never written', () => {
  assert.deepEqual([1, 2, 3, 9].map(logStatus), ['success', 'warning', 'error', '9']);
  assert.deepEqual(flatModules([{ id: 1, routes: [{ flow: [{ id: 2, routes: [{ flow: [{ id: 3 }] }] }] }, { flow: [{ id: 4 }] }] }]).map((m) => m.id), [1, 2, 3, 4]);
  assert.deepEqual(MAKE_TOOLS.map((t) => t.name), ['make_scenarios', 'make_executions']);
  assert.equal(SERVICES.make.label, 'Make (automations)');
  assert.equal(SERVICES.make.writes, false);
});

test('make: a 429 (too fast) waits Retry-After and tries again; still 429 after the retries = a clear error, nothing else called', async () => {
  const waits: number[] = []; _setMakeSleep(async (ms) => { waits.push(ms); });
  let n = 0;
  _setChatMakeFetch((async () => (++n <= 2
    ? new Response('slow down', { status: 429, headers: { 'retry-after': '3' } })
    : new Response(JSON.stringify({ response: { blueprint: { flow: [{ id: 1, module: 'openai-gpt-3:CreateCompletion', mapper: { model: 'gpt-5.6-luna' } }] } } })))) as any);
  const one = await makeScenarios(C, { scenario_id: '101' });
  assert.equal((one.data as any).modules[0].mapper.model, 'gpt-5.6-luna');
  assert.deepEqual(waits, [3000, 3000]);
  n = 0; waits.length = 0;
  _setChatMakeFetch((async () => { n++; return new Response('slow down', { status: 429 }); }) as any);
  await assert.rejects(makeScenarios(C, { scenario_id: '101' }), /rate limit/);
  assert.equal(n, MAKE_RETRIES + 1);
  _setChatMakeFetch(undefined); _setMakeSleep(undefined);
});
