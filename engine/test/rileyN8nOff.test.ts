// Riley cards: switch off the duplicate n8n workflows, and the 35 Apify scrapers (Alex 2026-11-29: "off for now, fix
// later": deactivate only, never delete). One card per list, posted once; on Alex's ✅ the engine deactivates each
// workflow through the n8n API, one by one, paced, and says which were switched off and which failed.
// Fake n8n (fetch), fake Airtable, own Postgres. Nothing live is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue } from '../src/queue.js';
import { JobContext } from '../src/context.js';
import { APIFY, DUPLICATES, N8N_OFF, N8N_OFF_ACTION, N8N_OFF_STAGE, OFF_LISTS, ensureOffCards, offCardFields, switchOffList } from '../src/agents/rileyN8nOff.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { decisionsTick } from '../src/decisions/loop.js';
import { decideRefusal } from '../src/hq/decisions.js';
import { STAGES } from '../src/stages/index.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const MAP = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../automations/n8n-map-2026-11-29.md'), 'utf8');

function cfg(o: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), n8nApiKey: 'n8n-test-key', n8nBaseUrl: 'https://n8n.test', airtableApiKey: undefined, dryRun: true, liveStages: [N8N_OFF_STAGE], ...o };
}

// ---------- fake n8n ----------
let wf: Record<string, { name: string; active: boolean }> = {};
let calls: { method: string; path: string }[] = [];
let failDeactivate = new Set<string>();
const fakeN8n = (async (u: string | URL, init?: RequestInit) => {
  const x = new URL(String(u)); const method = init?.method ?? 'GET';
  calls.push({ method, path: x.pathname });
  assert.equal((init?.headers as Record<string, string>)['X-N8N-API-KEY'], 'n8n-test-key');
  const m = /^\/api\/v1\/workflows\/([^/]+)(?:\/(\w+))?$/.exec(x.pathname);
  const w = m ? wf[decodeURIComponent(m[1])] : undefined;
  if (!m || !w) return new Response('{"message":"Not Found"}', { status: 404 });
  if (method === 'GET' && !m[2]) return Response.json({ id: m[1], ...w });
  if (method === 'POST' && m[2] === 'deactivate') {
    if (failDeactivate.has(m[1])) return new Response('{"message":"boom"}', { status: 500 });
    w.active = false; return Response.json({ id: m[1], ...w });
  }
  return new Response('{}', { status: 400 });
}) as typeof fetch;

// ---------- fake Airtable (Decisions) ----------
let rows: Record<string, Record<string, unknown>> = {};
let creates = 0;
const at = {
  async list(table: string, formula: string) {
    assert.equal(table, DECISIONS);
    const st = /\{Status\}='(\w+)'/.exec(formula)?.[1];
    const list = /FIND\('"list":"(\w+)"'/.exec(formula)?.[1];
    return Object.entries(rows).filter(([, f]) => (st ? f[DF.status] === st : true) && (list ? f[DF.action] === N8N_OFF_ACTION && String(f[DF.actionInput]).includes(`"list":"${list}"`) : true))
      .map(([id, f]) => ({ id, fields: { ...f } }));
  },
  async create(table: string, fields: Record<string, unknown>) { assert.equal(table, DECISIONS); creates++; const id = `recDecision${String(creates).padStart(6, '0')}`; rows[id] = { ...fields }; return id; },
  async update(_t: string, id: string, fields: Record<string, unknown>) { Object.assign(rows[id], fields); },
  async get(_t: string, id: string) { return rows[id] ? { id, fields: { ...rows[id] } } : null; },
};

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  wf = {}; calls = []; failDeactivate = new Set(); rows = {}; creates = 0;
  if (!skip) await db.query(`TRUNCATE riley_n8n_off_cards, riley_n8n_off; DELETE FROM jobs WHERE kind='${N8N_OFF_STAGE}'`);
});

test('the lists match the n8n map exactly: every "Duplicate" row but the error workflow, and the 35 Apify scrapers', () => {
  const dupIds = MAP.split('\n').filter((l) => /^\| .*\| Duplicate \|/.test(l)).map((l) => /\(`([^`]+)`\) \|/.exec(l)![1]);
  assert.equal(dupIds.length, 22, 'the map has 22 duplicates');
  assert.deepEqual(DUPLICATES.map((w) => w.id).sort(), dupIds.filter((id) => id !== 'NtpwlzuP2tuJM6OC5U_m9').sort(), 'all but N8N Email Error (n8n runs an error workflow on or off)');
  for (const w of DUPLICATES) assert.ok(MAP.includes(`${w.name} (\`${w.id}\`)`), `${w.name}: name and ID as in the map`);
  const apifyRow = MAP.split('\n').find((l) => l.startsWith('| 35 Apify scrapers:'))!;
  const pairs = [...apifyRow.split(' | ')[0].replace('| 35 Apify scrapers: ', '').matchAll(/([^,]+?) `([A-Za-z0-9]+)`/g)].map((m) => [m[1].trim(), m[2]]);
  assert.equal(pairs.length, 35);
  assert.deepEqual(APIFY.map((w) => [w.name, w.id]), pairs, 'the 35 by name and ID, in the map order');
  assert.equal(new Set([...DUPLICATES, ...APIFY].map((w) => w.id)).size, 21 + 35, 'no workflow on both cards');
  assert.ok(!/delete/i.test(OFF_LISTS.apify.title + OFF_LISTS.duplicates.title));
});

test('cards: one per list, posted once (a second run posts nothing); only when ✅ will act; names on the card, the list only in its input', { skip }, async () => {
  assert.deepEqual(await ensureOffCards(db, cfg({ liveStages: [] }), at), { posted: [], waiting: `${N8N_OFF_STAGE} not in LIVE_STAGES` });
  assert.deepEqual(await ensureOffCards(db, cfg({ n8nApiKey: undefined }), at), { posted: [], waiting: 'no N8N_API_KEY' });
  assert.equal(creates, 0);
  const first = await ensureOffCards(db, cfg(), at);
  assert.deepEqual(first.posted, [OFF_LISTS.duplicates.title, OFF_LISTS.apify.title]);
  assert.equal(OFF_LISTS.duplicates.title, 'Switch off 21 duplicate n8n workflows (the engine does their work)');
  assert.equal(OFF_LISTS.apify.title, 'Switch off the 35 Apify scraper workflows in n8n');
  assert.deepEqual((await ensureOffCards(db, cfg(), at)).posted, [], 'never re-posted');
  assert.equal(creates, 2);
  const apifyCard = Object.values(rows).find((f) => String(f[DF.actionInput]).includes('apify'))!;
  assert.equal(apifyCard[DF.agent], 'Riley');
  assert.equal(apifyCard[DF.action], N8N_OFF_ACTION);
  assert.deepEqual(JSON.parse(String(apifyCard[DF.actionInput])), { list: 'apify', count: 35 }, 'the workflows come from the engine, never from the card');
  assert.match(String(apifyCard[DF.fix]), /^1\. Storeleads Succeeded \(cXYPlATiQHyaUSFW\)\n2\. GMB Succeeded/);
  assert.match(String(apifyCard[DF.details]), /never deleted/);
  // Lost marker (e.g. a fresh database), card still in Airtable: found there, not posted again.
  await db.query('TRUNCATE riley_n8n_off_cards');
  assert.deepEqual((await ensureOffCards(db, cfg(), at)).posted, []);
  assert.equal(creates, 2);
  assert.match(String(offCardFields(OFF_LISTS.duplicates, false)[DF.checked]), /not in LIVE_STAGES/);
  assert.match(String(offCardFields(OFF_LISTS.duplicates, true)[DF.checked]), /N8N Email Error \(NtpwlzuP2tuJM6OC5U_m9\)/, 'the card says what was left out and why');
});

async function ctxFor(list: string, conf: Config) {
  const q = await enqueue(db, { kind: N8N_OFF_STAGE, recordId: `recDec${list}`, input: { list }, requestId: `t:${list}:${Date.now()}:${Math.random()}`, dryRun: conf.dryRun && !conf.liveStages.includes(N8N_OFF_STAGE) });
  return new JobContext(db, conf, q.job);
}

test('✅ (live): each workflow switched OFF one by one, paced; already off and failures reported by name; never deleted or edited', { skip }, async () => {
  for (const w of DUPLICATES) wf[w.id] = { name: w.name, active: true };
  wf[DUPLICATES[2].id].active = false;
  delete wf[DUPLICATES[5].id];
  failDeactivate.add(DUPLICATES[7].id);
  const paced: number[] = [];
  const ctx = await ctxFor('duplicates', cfg());
  assert.equal(ctx.dryRun, false);
  const r = await switchOffList(ctx, { fetchImpl: fakeN8n, pace: async (ms) => { paced.push(ms); } });
  assert.equal(paced.length, DUPLICATES.length - 1, 'a pause between workflows');
  assert.ok(paced.every((ms) => ms === N8N_OFF.paceMs));
  assert.ok(calls.every((c) => c.method === 'GET' || (c.method === 'POST' && c.path.endsWith('/deactivate'))), 'only reads and deactivate: no DELETE, no PUT');
  assert.equal(calls.filter((c) => c.method === 'POST').length, DUPLICATES.length - 2, 'not for the one already off or the missing one');
  assert.equal((r.off as string[]).length, 18);
  const msg = String(r.message);
  assert.match(msg, /^Switched off 18 of 21: \[Lead List Center\] 03 Verification Submit and Check; /);
  assert.match(msg, /Already off: 1 \(\[Lead List Center\] 05 DiscoGen Enrichment Run\)/);
  assert.match(msg, /NOT switched off: 2: \[Lead List Center\] Company Expansion Worker - 2,500 Batch \(not found in n8n\); \[Ingress\] Lead List Center Authenticated Sanitizer \(n8n POST .*HTTP 500\)/);
  assert.match(msg, /Nothing was deleted/);
  assert.equal(Object.values(wf).filter((w) => w.active).length, 1, 'only the one that failed is still on');
  const saved = (await db.query(`SELECT result, count(*)::int AS n FROM riley_n8n_off GROUP BY result ORDER BY result`)).rows;
  assert.deepEqual(saved, [{ result: 'already_off', n: 1 }, { result: 'failed', n: 2 }, { result: 'off', n: 18 }]);
  // A retry of the same job never repeats a finished workflow.
  calls = [];
  await switchOffList(ctx, { fetchImpl: fakeN8n, pace: async () => undefined });
  assert.equal(calls.length, 0, 'every workflow was its own finished step');
});

test('✅ (dry run, not in LIVE_STAGES): reads each scraper, switches nothing off; unknown list refused', { skip }, async () => {
  for (const w of APIFY) wf[w.id] = { name: w.name, active: true };
  const ctx = await ctxFor('apify', cfg({ liveStages: [] }));
  assert.equal(ctx.dryRun, true);
  const r = await switchOffList(ctx, { fetchImpl: fakeN8n, pace: async () => undefined });
  assert.ok(calls.every((c) => c.method === 'GET'));
  assert.equal(calls.length, 35);
  assert.match(String(r.message), /^Dry run \(riley\.n8n_switch_off not in LIVE_STAGES\): nothing switched off\. Would switch off 35 of 35: Storeleads Succeeded; /);
  assert.ok(Object.values(wf).every((w) => w.active));
  await assert.rejects(switchOffList(await ctxFor('everything', cfg()), { fetchImpl: fakeN8n }), /unknown list/);
  await assert.rejects(switchOffList(await ctxFor('apify', cfg({ n8nApiKey: undefined })), { fetchImpl: fakeN8n }), /no N8N_API_KEY/);
});

test('the ✅ route: an approved card starts riley.n8n_switch_off with just its list; only Alex approves it (Slack and HQ)', { skip }, async () => {
  assert.ok(STAGES[N8N_OFF_STAGE]);
  await ensureOffCards(db, cfg(), at);
  const [dupId, apifyId] = Object.keys(rows);
  const slack = {
    async post() { return { channel: 'C1', ts: 'ts1' }; },
    async reactions() { return [{ name: 'white_check_mark', users: ['U0ADSEJ9SDR'] }]; },
    async react() { /* */ },
  };
  const conf = cfg({ slackApprovers: ['U070Z26377C', 'U0ADSEJ9SDR'] } as Partial<Config>);
  Object.assign(rows[dupId], { [DF.status]: 'Waiting', [DF.slackChannel]: 'C1', [DF.slackTs]: 'ts1' });
  await decisionsTick(db, conf, at as any, slack as any);
  assert.equal(rows[dupId][DF.status], 'Waiting', "Josh's ✅ does not switch n8n workflows off");
  assert.deepEqual(await decideRefusal(at as any, dupId, false), { status: 403, error: 'only Alex switches n8n workflows off' });
  assert.equal(await decideRefusal(at as any, dupId, true), null, 'Alex may');
  rows[apifyId][DF.status] = 'Approved';
  await decisionsTick(db, conf, at as any, slack as any);
  const job = (await db.query(`SELECT input, dry_run FROM jobs WHERE kind=$1`, [N8N_OFF_STAGE])).rows;
  assert.equal(job.length, 1);
  assert.deepEqual(job[0].input, { list: 'apify', count: 35 });
  assert.equal(job[0].dry_run, false, 'live when riley.n8n_switch_off is in LIVE_STAGES');
});
