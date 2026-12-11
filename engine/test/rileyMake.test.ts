// Make fixes through Alex's card (Alex 2026-12-11): propose (GET only, one card), apply on ✅ (old values checked again,
// previous blueprint kept for undo, PATCH /scenarios/{id} {blueprint: "<json>"}), activate / deactivate, refusals.
// A fake Make API and a fake Airtable; nothing live is called. All ids and values are made up.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { ACTIONS } from '../src/decisions/loop.js';
import { STAGES } from '../src/stages/index.js';
import {
  MAKE_ACTION, MAKE_APPLY_STAGE, PROPOSE_MAKE_TOOL, _setRileyMakeFetch, makeEditState, planMakeEdits, proposeMakeChange, rollbackMakeChange, validateMakeChange,
} from '../src/agents/rileyMake.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const SID = '4400001';

function blueprint() {
  return {
    name: 'Reply Agent (test)',
    flow: [
      { id: 1, module: 'gateway:CustomWebHook', version: 1, parameters: { hook: 99001, maxResults: 1 }, mapper: {}, metadata: { designer: { name: 'Reply in' } } },
      { id: 2, module: 'openai-gpt-3:CreateCompletion', version: 1, parameters: { __IMTCONN__: 55001 }, mapper: { model: 'gpt-5', max_tokens: 800, messages: [{ role: 'system', content: 'You are a helpful replier. Keep it short.' }] }, metadata: { designer: { name: 'Draft reply' } } },
      { id: 3, module: 'builtin:BasicRouter', version: 1, routes: [{ flow: [
        { id: 4, module: 'http:ActionSendData', version: 3, parameters: { handleErrors: false }, mapper: { url: 'https://example.test/hook', method: 'post', headers: [{ name: 'Accept', value: 'json' }] }, filter: { name: 'only interested', conditions: [[{ a: '{{2.label}}', b: 'Interested', o: 'text:equal' }]] } },
      ] }] },
    ],
    metadata: { version: 1 },
  };
}

let scenarios: Record<string, { name: string; isActive: boolean; blueprint: any }> = {};
let calls: { method: string; path: string; body?: any }[] = [];
let failPatch = 0;
const fakeMake = (async (u: any, init: any) => {
  const p = new URL(String(u)); const path = p.pathname.replace(/^\/api\/v2/, '');
  const method = String(init?.method ?? 'GET');
  assert.equal(init?.headers?.authorization, 'Token make-test-token');
  const body = init?.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const m = /^\/scenarios\/(\d+)(?:\/(blueprint|start|stop))?$/.exec(path);
  const s = m ? scenarios[m[1]] : undefined;
  if (!m || !s) return json({ message: 'not found' }, 404);
  if (method === 'GET' && m[2] === 'blueprint') return json({ code: 'OK', response: { blueprint: s.blueprint, scheduling: { type: 'immediately' } } });
  if (method === 'GET' && !m[2]) return json({ scenario: { id: Number(m[1]), name: s.name, isActive: s.isActive, isPaused: false } });
  if (method === 'PATCH' && !m[2]) {
    if (failPatch) { failPatch--; return json({ message: 'bad blueprint' }, 400); }
    assert.equal(typeof body.blueprint, 'string', 'Make wants the blueprint as a JSON string');
    s.blueprint = JSON.parse(body.blueprint); return json({ scenario: { id: Number(m[1]), name: s.name } });
  }
  if (method === 'POST' && m[2] === 'start') { s.isActive = true; return json({ scenario: { isActive: true } }); }
  if (method === 'POST' && m[2] === 'stop') { s.isActive = false; return json({ scenario: { isActive: false } }); }
  return json({ message: 'no' }, 405);
}) as unknown as typeof fetch;

let db: Db;
before(async () => { _setRileyMakeFetch(fakeMake); if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { _setRileyMakeFetch(undefined); if (!skip) await db.end(); });
beforeEach(async () => {
  scenarios = { [SID]: { name: 'Reply Agent (test)', isActive: true, blueprint: blueprint() } }; calls = []; failPatch = 0;
  if (!skip) {
    await db.query('TRUNCATE jobs, steps, receipts, events, riley_make_rollbacks RESTART IDENTITY CASCADE');
    await db.query(`DELETE FROM agent_memory WHERE refs->>'scenario' = $1`, [SID]);
  }
});

/** DRY_RUN stays on (as on the server); live stages as given. No Airtable (activity log off). */
function cfg(live: string[]): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), dryRun: true, liveStages: live,
    airtableApiKey: '', makeApiToken: 'make-test-token', makeBaseUrl: 'https://make.test/api/v2' };
}
let n = 0;
async function apply(input: Record<string, unknown>, live: string[]) {
  const c = cfg(live);
  const q = await enqueue(db, { kind: MAKE_APPLY_STAGE, recordId: `recDec${String(++n).padStart(11, '0')}`, input, dryRun: c.dryRun && !c.liveStages.includes(MAKE_APPLY_STAGE), maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = (await getJob(db, q.job.id))!.job; if (['succeeded', 'failed', 'needs_review'].includes(j.status)) return j; }
  throw new Error('job did not settle');
}
const fakeAt = () => { const made: Record<string, unknown>[] = []; return { made, at: { create: async (t: string, f: Record<string, unknown>) => { assert.equal(t, DECISIONS); made.push(f); return `recCard${String(made.length).padStart(10, '0')}`; } } }; };
const EDIT = { scenario_id: SID, action: 'edit', changes: [{ module: 2, path: 'mapper.model', old: 'gpt-5', new: 'gpt-5.6-luna' }], agent: 'Riley' };
const writes = () => calls.filter((c) => c.method !== 'GET');

test('wired: the card action starts riley.make_apply, which is a registered stage; the chat tool takes the change', () => {
  assert.equal(ACTIONS[MAKE_ACTION], MAKE_APPLY_STAGE);
  assert.ok(STAGES[MAKE_APPLY_STAGE]);
  assert.equal(PROPOSE_MAKE_TOOL.name, 'propose_make_change');
});

test('validate: refuses delete, connections, keys, webhooks, secret paths and key-looking values', () => {
  const bad = (x: unknown) => { const v = validateMakeChange(x); assert.ok('error' in v, JSON.stringify(x)); return (v as any).error as string; };
  assert.match(bad({ scenario_id: SID, action: 'delete' }), /^refused: the engine never deletes/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 2, path: 'parameters.__IMTCONN__', old: 1, new: 2 }] }), /^refused:.*connection/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 1, path: 'parameters.hook', old: 1, new: 2 }] }), /^refused:/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 4, path: 'mapper.headers.0.api_key', old: 'a', new: 'b' }] }), /^refused:/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 4, path: 'mapper.headers', old: [], new: [{ name: 'Authorization', value: 'x' }] }] }), /^refused:/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.model', old: 'a', new: 'sk-' + 'x'.repeat(24) }] }), /^refused:.*key, token/);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 2, path: 'routes.0', old: 1, new: 2 }] }), /mapper\., parameters\. or filter\./);
  assert.match(bad({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.__proto__.x', old: 1, new: 2 }] }), /path like/);
  assert.match(bad({ scenario_id: 'abc', changes: [] }), /scenario_id/);
  assert.match(bad({ scenario_id: SID, action: 'activate', changes: [{ module: 2, path: 'mapper.model', old: 1, new: 2 }] }), /takes no changes/);
  assert.match(bad({ scenario_id: SID, changes: Array.from({ length: 11 }, () => ({ module: 2, path: 'mapper.model', old: 1, new: 2 })) }), /at most 10/);
  assert.ok('change' in validateMakeChange({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.max_tokens', old: 800, new: 400 }] }), 'a token COUNT is a setting, not a secret');
  const ok = validateMakeChange(EDIT);
  assert.ok('change' in ok && ok.change.edits.length === 1);
});

test('plan: minimal edit on a copy (nested routes too); mismatch = "is now"; webhook module refused; text edit once only', () => {
  const bp = blueprint();
  const p = planMakeEdits(bp, (validateMakeChange({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.model', old: 'gpt-5', new: 'gpt-5.6-luna' }, { module: 4, path: 'filter.name', old: 'only interested', new: 'interested only' }] }) as any).change);
  assert.deepEqual([p.mismatches, p.refused, p.invalid], [[], [], []]);
  assert.equal(p.next.flow[1].mapper.model, 'gpt-5.6-luna');
  assert.equal(p.next.flow[2].routes[0].flow[0].filter.name, 'interested only');
  assert.equal((bp.flow[1] as any).mapper.model, 'gpt-5', 'the input is never changed');
  assert.equal(JSON.stringify({ ...p.next, flow: null }), JSON.stringify({ ...bp, flow: null }), 'nothing else changes');
  assert.match(p.lines[0], /^module 2 \(openai-gpt-3:CreateCompletion "Draft reply"\): mapper\.model "gpt-5" → "gpt-5\.6-luna"$/);
  const mm = planMakeEdits(bp, (validateMakeChange({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.max_tokens', old: 500, new: 900 }] }) as any).change);
  assert.match(mm.mismatches[0], /mapper\.max_tokens is now 800, the card says 500/);
  const hook = planMakeEdits(bp, (validateMakeChange({ scenario_id: SID, changes: [{ module: 1, path: 'parameters.maxResults', old: 1, new: 5 }] }) as any).change);
  assert.match(hook.refused[0], /webhook/);
  const text = planMakeEdits(bp, (validateMakeChange({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.messages.0.content', find: 'Keep it short.', replace: 'Keep it under 80 words.' }] }) as any).change);
  assert.equal(text.next.flow[1].mapper.messages[0].content, 'You are a helpful replier. Keep it under 80 words.');
  const twice = planMakeEdits(bp, (validateMakeChange({ scenario_id: SID, changes: [{ module: 2, path: 'mapper.messages.0.content', find: 'e', replace: 'E' }] }) as any).change);
  assert.match(twice.mismatches[0], /found \d+ times now/);
  assert.equal(makeEditState(p.next, (validateMakeChange(EDIT) as any).change), 'applied');
  assert.equal(makeEditState(bp, (validateMakeChange(EDIT) as any).change), 'not_applied');
});

test('propose: reads Make (GET only), makes ONE card with scenario, module, old → new and why; nothing changes', async () => {
  const { made, at } = fakeAt();
  const r = await proposeMakeChange(cfg([]), at, { title: 'Make 4400001: Reply Agent model gpt-5 → gpt-5.6-luna', why: 'The old model name is retired; replies fail.', ...EDIT }, { agent: 'Riley', by: 'Alex' });
  assert.equal(r.rec, 'recCard0000000001');
  assert.equal(made.length, 1);
  assert.ok(calls.every((c) => c.method === 'GET'), 'propose never writes to Make');
  assert.equal(scenarios[SID].blueprint.flow[1].mapper.model, 'gpt-5');
  const f = made[0];
  assert.equal(f[DF.action], MAKE_ACTION);
  assert.equal(f[DF.agent], 'Riley');
  assert.equal(f[DF.status], 'New');
  assert.match(String(f[DF.fix]), /"Reply Agent \(test\)" \(4400001\)/);
  assert.match(String(f[DF.fix]), /1\. module 2 \(openai-gpt-3:CreateCompletion "Draft reply"\): mapper\.model "gpt-5" → "gpt-5\.6-luna"/);
  assert.match(String(f[DF.issue]), /retired/);
  assert.match(String(f[DF.checked]), /not in LIVE_STAGES/);
  assert.match(String(f[DF.details]), /riley-make-rollback/);
  const input = JSON.parse(String(f[DF.actionInput]));
  assert.deepEqual([input.scenario_id, input.action, input.changes[0].new, input.agent], [SID, 'edit', 'gpt-5.6-luna', 'Riley']);
  // A wrong old value, a refused change or a no-op: no card.
  await assert.rejects(proposeMakeChange(cfg([]), at, { title: 'Make: tokens', why: 'Too long replies.', scenario_id: SID, changes: [{ module: 2, path: 'mapper.max_tokens', old: 500, new: 300 }] }, { agent: 'Riley' }), /does not match Make now/);
  await assert.rejects(proposeMakeChange(cfg([]), at, { title: 'Make: delete it', why: 'Not used anymore.', scenario_id: SID, action: 'delete' }, { agent: 'Riley' }), /refused/);
  await assert.rejects(proposeMakeChange(cfg([]), at, { title: 'Make: switch on', why: 'Should run again.', scenario_id: SID, action: 'activate' }, { agent: 'Riley' }), /already active/);
  await assert.rejects(proposeMakeChange({ ...cfg([]), makeApiToken: '' }, at, { title: 'Make: x y z', why: 'Something.', ...EDIT }, { agent: 'Riley' }), /not connected/);
  assert.equal(made.length, 1);
  assert.equal(writes().length, 0);
});

test('apply dry run (not in LIVE_STAGES): checks against Make, writes nothing', { skip }, async () => {
  const j = await apply(EDIT, []);
  assert.equal(j.status, 'succeeded');
  assert.match(String((j.result as any).message), /^Dry run \(add riley\.make_apply to LIVE_STAGES\): checked against Make, nothing changed\. Would make 1 change/);
  assert.equal(writes().length, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM riley_make_rollbacks')).rows[0].n, 0);
});

test('apply live: old value checked, previous blueprint kept, PATCH body is the blueprint as a JSON string, memory row, undo', { skip }, async () => {
  const j = await apply(EDIT, [MAKE_APPLY_STAGE]);
  assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
  const msg = String((j.result as any).message);
  assert.match(msg, /^Applied on Alex's ✅ through the Make API: 1 change\(s\) in "Reply Agent \(test\)" \(4400001\)/);
  assert.match(msg, /rollback #1\)\. Undo: .*riley-make-rollback 1 --yes/);
  const w = writes();
  assert.equal(w.length, 1);
  assert.deepEqual([w[0].method, w[0].path], ['PATCH', `/scenarios/${SID}`]);
  assert.deepEqual(Object.keys(w[0].body), ['blueprint']);
  const sent = JSON.parse(w[0].body.blueprint);
  assert.equal(sent.flow[1].mapper.model, 'gpt-5.6-luna');
  const expect = blueprint(); (expect.flow[1] as any).mapper.model = 'gpt-5.6-luna';
  assert.deepEqual(sent, expect, 'only the one value changed');
  const rb = (await db.query('SELECT * FROM riley_make_rollbacks')).rows[0];
  assert.equal(rb.previous.flow[1].mapper.model, 'gpt-5');
  assert.equal(rb.was_active, true);
  assert.ok(rb.applied_at);
  const mem = (await db.query(`SELECT agent, source, kind, title, refs FROM agent_memory WHERE refs->>'scenario'=$1`, [SID])).rows;
  assert.equal(mem.length, 1);
  assert.deepEqual([mem[0].agent, mem[0].source, mem[0].kind], ['Riley', 'engine', 'did']);
  assert.match(mem[0].title, /Changed Make scenario "Reply Agent \(test\)" \(4400001\)/);
  assert.equal(Number(mem[0].refs.rollback), 1);
  // Undo: without --yes it only says; with --yes the saved blueprint goes back.
  const c = cfg([MAKE_APPLY_STAGE]);
  assert.match(await rollbackMakeChange(db, c, 1), /^Would put back the saved blueprint/);
  assert.equal(scenarios[SID].blueprint.flow[1].mapper.model, 'gpt-5.6-luna');
  assert.match(await rollbackMakeChange(db, c, 1, { yes: true }), /^Undone:/);
  assert.equal(scenarios[SID].blueprint.flow[1].mapper.model, 'gpt-5');
  assert.match(await rollbackMakeChange(db, c, 1, { yes: true }), /already undone/);
});

test('apply refuses when Make changed since the card ("it changed"): nothing written, nothing saved', { skip }, async () => {
  scenarios[SID].blueprint.flow[1].mapper.model = 'gpt-5.4-mini'; // someone changed it by hand
  const j = await apply(EDIT, [MAKE_APPLY_STAGE]);
  assert.equal(j.status, 'failed');
  assert.match(String(j.error), /it changed: "Reply Agent \(test\)" is not what the card was made from \(module 2 .*mapper\.model is now "gpt-5\.4-mini", the card says "gpt-5"\)\. Nothing changed/);
  assert.equal(writes().length, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM riley_make_rollbacks')).rows[0].n, 0);
});

test('apply refuses delete / connection / webhook changes even on a hand-made card', { skip }, async () => {
  for (const input of [
    { scenario_id: SID, action: 'delete' },
    { scenario_id: SID, changes: [{ module: 2, path: 'parameters.__IMTCONN__', old: 55001, new: 55002 }] },
    { scenario_id: SID, changes: [{ module: 1, path: 'parameters.maxResults', old: 1, new: 5 }] },
  ]) {
    const j = await apply(input, [MAKE_APPLY_STAGE]);
    assert.equal(j.status, 'failed', JSON.stringify(input));
    assert.match(String(j.error), /refused/);
  }
  assert.equal(writes().length, 0);
});

test('a refused save leaves Make as it was; the undo point is still kept', { skip }, async () => {
  failPatch = 1;
  const j = await apply(EDIT, [MAKE_APPLY_STAGE]);
  assert.equal(j.status, 'failed');
  assert.match(String(j.error), /Make refused PATCH \/scenarios\/4400001: HTTP 400/);
  assert.equal(scenarios[SID].blueprint.flow[1].mapper.model, 'gpt-5');
  const rb = (await db.query('SELECT applied_at FROM riley_make_rollbacks')).rows[0];
  assert.equal(rb.applied_at, null);
});

test('deactivate / activate as card actions (never delete); undo switches back', { skip }, async () => {
  const off = await apply({ scenario_id: SID, action: 'deactivate', agent: 'Riley' }, [MAKE_APPLY_STAGE]);
  assert.equal(off.status, 'succeeded', JSON.stringify(off.error));
  assert.match(String((off.result as any).message), /switch "Reply Agent \(test\)" \(4400001\) OFF/);
  assert.equal(scenarios[SID].isActive, false);
  assert.deepEqual(writes().map((c) => [c.method, c.path]), [['POST', `/scenarios/${SID}/stop`]]);
  const again = await apply({ scenario_id: SID, action: 'deactivate' }, [MAKE_APPLY_STAGE]);
  assert.match(String((again.result as any).message), /already off: nothing to do/);
  const c = cfg([MAKE_APPLY_STAGE]);
  assert.match(await rollbackMakeChange(db, c, 1, { yes: true }), /^Undone/);
  assert.equal(scenarios[SID].isActive, true);
  const on = await apply({ scenario_id: SID, action: 'activate' }, [MAKE_APPLY_STAGE]);
  assert.match(String((on.result as any).message), /already active/);
  assert.ok(!calls.some((c) => c.method === 'DELETE'));
});
