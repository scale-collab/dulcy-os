// 2026-12-01: each workspace's own EmailBison key (EMAILBISON_KEY_WS<ID>, or Airtable's "EmailBison API" at runtime).
// The engine NEVER calls switch-workspace (Alex 2026-12-01: a switch moved Alex out of the workspace he was viewing in
// send.dulcy.io). No own key = the workspace is skipped with a clear message. The fake EmailBison fails any switch call.
// Keys never reach logs, errors, results or a terminal. Fake EmailBison and fake Airtable only; fake keys only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { PermanentError } from '../src/errors.js';
import { bisonFor, bisonForTeam, bisonKeyFor, canReach, clearBisonKeyCache, createBisonClient, findCampaignWorkspace, isOwnKeyName, loadOwnKey, ownKeyOf } from '../src/providers/emailbison.js';
import { BISON_KEY_FIELD, BISON_KEY_TABLE, createAirtableClient } from '../src/providers/airtable.js';
import { memAirtable, serveAirtable } from './fakes/airtableMem.js';
import { bisonKeysSync, hostScript, mergeEnv, planKeys, HEADER, WSF, type WsKey } from '../src/bisonKeysSync.js';
import { startFakeBison, type FakeBison } from './fakes/bison.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const OWN78 = '78|ownKeyOfTheMarketingCartel0000';
let db: Db;
let bison: FakeBison;

const c = (id: number, bounced: number, contacted: number, progress: number, team = 2) => ({ id, name: `C${id}`, status: 'active', bounced, contacted, progress, leads: new Set<string>(), senders: [], steps: [], team });
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), emailBisonKeys: { dulcy: bison.key, ws78: OWN78 }, emailBisonBaseUrl: bison.url, dryRun: true, liveStages: [], ...over };
}

before(async () => { bison = await startFakeBison(); if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { bison.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  clearBisonKeyCache();
  Object.assign(bison, { ownKeys: { [OWN78]: 78 }, keyed: [], calls: [], switches: 0, currentTeam: 2, otherToolSwitches: false, listRace: {}, workspaces: [{ id: 2, name: 'Dulcy' }, { id: 78, name: 'The Marketing Cartel' }],
    campaigns: [c(1, 50, 1000, 40), c(7, 60, 1000, 50, 78), c(8, 30, 1000, 80, 78)] });
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
});

// ---------- the provider: which key, and whether it switches ----------
test('config: EMAILBISON_KEY_WS72 is parsed as the own key of workspace 72; a shared key name is not an own key', async () => {
  const conf = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', EMAILBISON_KEY_DULCY: 'shared-key-1', EMAILBISON_KEY_WS72: 'own-key-72' } as NodeJS.ProcessEnv);
  assert.equal(ownKeyOf(conf, 72), 'own-key-72');
  assert.equal(ownKeyOf(conf, 2), undefined);
  assert.equal(ownKeyOf(conf, undefined), undefined);
  assert.ok(isOwnKeyName('ws72')); assert.ok(!isOwnKeyName('dulcy')); assert.ok(!isOwnKeyName('wsx'));
  assert.ok(await canReach(conf, 'dulcy', 72));
  assert.ok(!await canReach(conf, 'dulcy', 5), 'the shared key no longer reaches other workspaces (never switched)');
});

test('own key: read with it, no switch-workspace call, right workspace even while another tool moves the shared key', async () => {
  bison.otherToolSwitches = true; // n8n moves the shared key after every call
  (bison as any).listRace = { 78: 2 }; // a shared-key list of 78 would answer from workspace 2
  const b = bisonForTeam(cfg(), 'dulcy', 78);
  assert.equal(b.keyMode, 'own');
  assert.deepEqual((await b.listCampaigns()).map((x) => x.id).sort(), [7, 8]);
  await b.confirmCampaignHere(7);
  assert.equal(bison.keyed.filter((k) => k.includes('switch-workspace')).length, 0, 'never switched');
  assert.ok(bison.keyed.every((k) => k.startsWith('own:78 ')));
});

test('no own key (and no Airtable): a clear PermanentError, no request at all, never the shared key + switch', async () => {
  const msg = /^no own EmailBison key for workspace 2 on the server: run bison-keys-sync$/;
  assert.throws(() => bisonForTeam(cfg(), 'dulcy', 2), (e: Error) => e instanceof PermanentError && msg.test(e.message));
  assert.throws(() => bisonFor(cfg(), 'dulcy', 2), (e: Error) => e instanceof PermanentError && msg.test(e.message));
  assert.throws(() => createBisonClient({ apiKey: bison.key, baseUrl: bison.url, teamId: 2 }), (e: Error) => e instanceof PermanentError && msg.test(e.message), 'a shared key with a workspace ID is refused');
  assert.deepEqual(bison.keyed, [], 'nothing was sent');
  assert.equal(bison.switches, 0);
  assert.equal(createBisonClient({ apiKey: 'k', baseUrl: bison.url }).keyMode, 'key', 'a key with no workspace (listing workspaces) is fine');
});

test('listing workspaces with the admin key is fine: GET /api/workspaces only, no switch', async () => {
  const list = await createBisonClient({ apiKey: bison.key, baseUrl: bison.url }).listWorkspaces();
  assert.ok(list.length >= 1);
  assert.equal(bison.switches, 0);
  assert.ok(bison.keyed.every((k) => k.endsWith(' GET /api/workspaces')), bison.keyed.join(', '));
});

test('bisonFor (builds, launches, top-ups, Echo, chat, stats): the own key of the job\'s workspace ID, else refused (never switched)', async () => {
  const conf = cfg({ emailBisonTeams: { client: 78 } });
  assert.equal(bisonFor(conf, 'dulcy', 78).keyMode, 'own', 'workspace ID from the job');
  assert.equal(bisonFor(conf, 'client').keyMode, 'own', 'workspace ID from EMAILBISON_TEAM_<NAME>');
  assert.throws(() => bisonFor(conf, 'dulcy', 2), /no own EmailBison key for workspace 2 on the server: run bison-keys-sync/);
  assert.ok(await bisonKeyFor({ emailBisonKeys: { ws78: 'k' }, emailBisonTeams: {} }, 'client-without-a-named-key', 78), 'an own key is enough');
  assert.ok(!await bisonKeyFor({ emailBisonKeys: { ws78: 'k' }, emailBisonTeams: {} }, 'client-without-a-named-key', 5));
  assert.ok(!await bisonKeyFor({ emailBisonKeys: { dulcy: 'shared' }, emailBisonTeams: {} }, 'dulcy', 5), 'a named shared key does not reach a workspace ID');
  await bisonFor(conf, 'dulcy', 78).pauseCampaign(7);
  assert.equal(bison.campaigns.find((x) => x.id === 7)!.status, 'paused');
  assert.deepEqual(bison.keyed, ['own:78 PATCH /api/campaigns/7/pause']);
});

test('whereis: each workspace with its own key is asked with it; one without is skipped, never switched to', async () => {
  const found = await findCampaignWorkspace(cfg(), 'dulcy', 7, [2, 78]);
  assert.deepEqual(found.map((f) => f.teamId), [78]);
  assert.deepEqual(bison.keyed, ['own:78 GET /api/campaigns']);
  assert.equal(bison.switches, 0);
});

test('own key: "switch to the workspace" = the record is elsewhere: a plain refusal, never retried as "the key moved"', async () => {
  const b = bisonForTeam(cfg(), 'dulcy', 78);
  await assert.rejects(b.campaignSenders(1), (e: Error) => e instanceof PermanentError && /not in workspace 78/.test(e.message) && !e.message.includes(OWN78));
});

test('errors never quote the key, even when EmailBison\'s answer echoes it', async () => {
  const key = 'secretOwnKey1234567890';
  const echo: typeof fetch = async () => new Response(JSON.stringify({ message: `Token ${key} is not valid for this action` }), { status: 422 });
  const b = createBisonClient({ apiKey: key, baseUrl: 'http://bison.invalid', teamId: 5, ownKey: true, fetchImpl: echo });
  await assert.rejects(b.listCampaigns(), (e: Error) => !e.message.includes(key) && /\[key\]/.test(e.message));
  assert.throws(() => createBisonClient({ apiKey: key, baseUrl: 'http://bison.invalid', teamId: 5, fetchImpl: echo }), (e: Error) => /no own EmailBison key for workspace 5/.test(e.message) && !e.message.includes(key));
});

// ---------- the bounce check ----------
async function settle(conf: Config, id: number) {
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
  throw new Error('job did not settle');
}

test('bounce check (all): a workspace with its own key is read and paused with it; one without (2) is skipped and said once; no switch', { skip }, async () => {
  (bison as any).listRace = { 78: 2 }; // a shared-key read of 78 would be answered by workspace 2 (campaign 607's case)
  const q = await enqueue(db, { kind: 'bounce.check', recordId: 'bounce:all', input: { workspace: 'all' }, dryRun: false, maxAttempts: 3, deadlineMs: 60_000 });
  const j = await settle(cfg({ dryRun: false, liveStages: ['bounce.check'] }), Number(q.job.id));
  assert.equal(j.status, 'succeeded', j.error);
  assert.deepEqual(j.result.paused.map((p: any) => `${p.teamId}:${p.id}`).sort(), ['78:7'], 'only the workspace with its own key');
  assert.deepEqual(j.result.watch.map((p: any) => `${p.teamId}:${p.id}`), ['78:8']);
  assert.equal(bison.campaigns.find((x) => x.id === 7)!.status, 'paused');
  assert.equal(bison.campaigns.find((x) => x.id === 1)!.status, 'active', 'workspace 2 (no own key) is not touched');
  assert.equal(bison.switches, 0, 'no switch-workspace call at all');
  assert.deepEqual(bison.keyed.filter((k) => !k.startsWith('own:78 ')), ['shared:2 GET /api/workspaces'], 'the shared key only lists workspaces');
  assert.ok(bison.keyed.includes('own:78 PATCH /api/campaigns/7/pause'));
  assert.equal(j.result.noKeySkipped, 1);
  assert.equal(j.result.message.match(/skipped 1 workspace with no own key/g)?.length, 1, j.result.message);
});

test('a refused own key: the job says which workspace failed; the key is in no error, result or log line', { skip }, async () => {
  const bad = 'wrongOwnKeyValue0099887766';
  const conf = cfg({ emailBisonKeys: { dulcy: bison.key, ws78: bad } });
  const said: string[] = [];
  // The engine logs through console (log.ts): every line it writes during the job is captured.
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a: unknown[]) => { said.push(a.map(String).join(' ')); };
  console.error = console.log; console.warn = console.log;
  let j: any;
  try {
    const q = await enqueue(db, { kind: 'bounce.check', recordId: 'bounce:all', input: { workspace: 'all' }, dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
    j = await settle(conf, Number(q.job.id));
  } finally {
    console.log = orig.log; console.error = orig.error; console.warn = orig.warn;
  }
  assert.equal(j.status, 'succeeded', j.error);
  assert.equal(j.result.failed.length, 1);
  assert.match(j.result.failed[0], /The Marketing Cartel \(78\).*HTTP 401/);
  const everything = JSON.stringify({ j, steps: (await db.query('SELECT * FROM steps')).rows, events: (await db.query('SELECT * FROM events')).rows }) + said.join('\n');
  assert.ok(!everything.includes(bad), 'the key is nowhere');
});

// ---------- the Airtable fallback (Alex 2026-12-01): Workspace IDs → "EmailBison API", read at runtime ----------
const AT_KEY78 = '78|airtableOwnKeyOfTheCartel1111';
const AT_KEY_NEW = '91|brandNewOnboardedClientKey2222';
function atTables() {
  return {
    [BISON_KEY_TABLE]: {
      recWS00000000078A: { ID: 78, Name: 'The Marketing Cartel', Status: 'Active', [BISON_KEY_FIELD]: AT_KEY78 },
      recWS00000000091A: { ID: 91, Name: 'New Client', Status: 'Active', [BISON_KEY_FIELD]: AT_KEY_NEW },
      recWS00000000044A: { ID: 44, Name: 'Lead Flo', Status: 'Inactive', [BISON_KEY_FIELD]: 'x|inactiveKeyZZZZZZZZZZZ' },
    },
  };
}
async function withAirtable<T>(tables: any, run: (atUrl: string, reads: string[]) => Promise<T>): Promise<T> {
  const mem = memAirtable(tables);
  const reads: string[] = [];
  const orig = mem.list.bind(mem);
  mem.list = async (t: string, f: string) => { reads.push(`${t} ${f}`); return orig(t, f); };
  const srv = await serveAirtable(mem);
  try { return await run(srv.url, reads); } finally { srv.close(); }
}
const atCfg = (atUrl: string, keys: Record<string, string> = { dulcy: bison.key }) => cfg({ emailBisonKeys: keys, airtableApiKey: 'at-token', airtableBaseUrl: atUrl });

test('Airtable fallback: an env key wins (Airtable is not even asked)', async () => {
  await withAirtable(atTables(), async (atUrl, reads) => {
    await bisonForTeam(atCfg(atUrl, { dulcy: bison.key, ws78: OWN78 }), 'dulcy', 78).listCampaigns();
    assert.ok(await loadOwnKey(atCfg(atUrl, { dulcy: bison.key, ws78: OWN78 }), 78));
    assert.deepEqual(bison.keyed, ['own:78 GET /api/campaigns'], 'the env key was used');
    assert.equal(reads.length, 0, 'no Airtable read');
  });
});

test('Airtable fallback: no env key → that one field of that one Active record, cached; used as the own key; never a switch', async () => {
  bison.ownKeys = { [AT_KEY78]: 78, [AT_KEY_NEW]: 91 };
  await withAirtable(atTables(), async (atUrl, reads) => {
    const c = atCfg(atUrl);
    const b = bisonForTeam(c, 'dulcy', 78);
    assert.equal(b.keyMode, 'own');
    assert.deepEqual((await b.listCampaigns()).map((x) => x.id).sort(), [7, 8]);
    await bisonForTeam(c, 'dulcy', 78).listCampaigns();
    assert.equal(reads.length, 1, 'read once, then from memory');
    assert.match(reads[0], /AND\(\{ID\}=78,\{Status\}='Active'\)/);
    assert.ok(await loadOwnKey(c, 91), 'a brand-new onboarded client works without bison-keys-sync');
    assert.ok(!await loadOwnKey(c, 44), 'an inactive record\'s key is not used');
    assert.ok(!await loadOwnKey(c, 2), 'no record = no key');
    assert.equal(bison.switches, 0);
    assert.ok(bison.keyed.every((k) => k.startsWith('own:78 ')), bison.keyed.join(', '));
  });
});

test('Airtable fallback: only the key field is asked for (fields[] = EmailBison API), in Workspace IDs', async () => {
  const seen: string[] = [];
  const f = (async (u: unknown) => { seen.push(String(u)); return new Response(JSON.stringify({ records: [{ id: 'recX', fields: { [BISON_KEY_FIELD]: 'k|someKeyValue123' } }] }), { status: 200 }); }) as typeof fetch;
  const at = createAirtableClient({ apiKey: 't', baseId: 'appTEST', baseUrl: 'http://at.invalid', fetchImpl: f });
  assert.equal(await at.workspaceBisonKey(78), 'k|someKeyValue123');
  assert.deepEqual(new URL(seen[0]).searchParams.getAll('fields[]'), [BISON_KEY_FIELD]);
  assert.ok(seen[0].includes(`/${BISON_KEY_TABLE}?`));
});

test('Airtable fallback: neither key → skipped with the clear message (bounce check), never a switch', { skip }, async () => {
  bison.ownKeys = { [AT_KEY78]: 78 };
  await withAirtable(atTables(), async (atUrl) => {
    const q = await enqueue(db, { kind: 'bounce.check', recordId: 'bounce:all', input: { workspace: 'all' }, dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
    const j = await settle(atCfg(atUrl), Number(q.job.id));
    assert.equal(j.status, 'succeeded', j.error);
    assert.equal(j.result.workspaces, 1, 'only 78 (its key from Airtable)');
    assert.match(j.result.message, /skipped 1 workspace with no own key/);
    assert.equal(bison.switches, 0);
    await assert.rejects(bisonForTeam(atCfg(atUrl), 'dulcy', 2).listCampaigns(), (e: Error) => e instanceof PermanentError && /^no own EmailBison key for workspace 2 on the server: run bison-keys-sync$/.test(e.message));
  });
});

test('Airtable fallback: the key never appears in logs, errors, job results, steps or events', { skip }, async () => {
  const bad = '78|airtableKeyThatEmailBisonRefuses99';
  const said: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a: unknown[]) => { said.push(a.map(String).join(' ')); };
  console.error = console.log; console.warn = console.log;
  let j: any; let err = '';
  try {
    await withAirtable({ [BISON_KEY_TABLE]: { recWS00000000078A: { ID: 78, Name: 'The Marketing Cartel', Status: 'Active', [BISON_KEY_FIELD]: bad } } }, async (atUrl) => {
      const c = atCfg(atUrl);
      // EmailBison refuses it and echoes it back: the error carries [key], never the value.
      const echo = (async () => new Response(JSON.stringify({ message: `Token ${bad} is not valid` }), { status: 422 })) as unknown as typeof fetch;
      await bisonForTeam(c, 'dulcy', 78, { fetchImpl: echo }).listCampaigns().catch((e) => { err = String(e.message); });
      const q = await enqueue(db, { kind: 'bounce.check', recordId: 'bounce:all', input: { workspace: 'all' }, dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
      j = await settle(c, Number(q.job.id));
    });
  } finally {
    console.log = orig.log; console.error = orig.error; console.warn = orig.warn;
  }
  assert.match(err, /\[key\]/);
  assert.match(j.result.failed[0], /The Marketing Cartel \(78\).*HTTP 401/);
  const everything = err + JSON.stringify({ j, steps: (await db.query('SELECT * FROM steps')).rows, events: (await db.query('SELECT * FROM events')).rows }) + said.join('\n');
  assert.ok(!everything.includes(bad), 'the key is nowhere');
});

test('the block stays everywhere else: no other Airtable read can ask for or receive the "EmailBison API" field', async () => {
  const asked: string[] = [];
  const f = (async (u: unknown) => { asked.push(String(u)); return new Response(JSON.stringify({ records: [{ id: 'recWS00000000078A', fields: { ID: 78, Name: 'Cartel', [BISON_KEY_FIELD]: 'leak|keyValue', 'EmailBison API': 'leak|keyValue' } }] }), { status: 200 }); }) as typeof fetch;
  const at = createAirtableClient({ apiKey: 't', baseId: 'appTEST', baseUrl: 'http://at.invalid', fetchImpl: f });
  await assert.rejects(at.list(BISON_KEY_TABLE, `{ID}=78`, [BISON_KEY_FIELD]), /never read here/);
  await assert.rejects(at.list(BISON_KEY_TABLE, `{ID}=78`, ['Name', 'EmailBison API'], 10, { byName: true }), /never read here/);
  await assert.rejects(at.list(BISON_KEY_TABLE, `{EmailBison API}!=''`, ['Name'], 10, { byName: true }), /never read here/);
  await assert.rejects(at.get(BISON_KEY_TABLE, 'recWS00000000078A', [BISON_KEY_FIELD]), /never read here/);
  assert.equal(asked.length, 0, 'refused before any request');
  // A read that names no fields (Airtable then returns every field) never hands the key back.
  const rows = await at.list(BISON_KEY_TABLE, `{ID}=78`, []);
  assert.ok(!JSON.stringify(rows).includes('leak|keyValue'), 'stripped from the answer');
  assert.equal(rows[0].fields.Name, 'Cartel');
});

// ---------- bison-keys-sync ----------
const KEYS = { acme: '12|acmeKeyAAAAAAAAAAAAAAAAAAAAAA', twenty: '34|twentyWestKeyBBBBBBBBBBBBBBB', hm: '16|humanMarketingKeyCCCCCCCCCCC' };
const rec = (id: string, name: string, status: string, ws: number | null, key: string) => ({ id, fields: { [WSF.name]: name, [WSF.status]: status, [WSF.id]: ws, [WSF.key]: key } });
const ROWS = [
  rec('recA', 'Acme', 'Active', 12, KEYS.acme),
  rec('recT', 'Twenty West Media', 'Active', 34, KEYS.twenty),
  rec('recH', 'Human Marketing', 'Active', 16, KEYS.hm),
  rec('recN', 'No Key Co', 'Active', 50, ''),
  rec('recX', 'No ID Co', 'Active', null, 'x|someKeyDDDDDDDDDDDDDD'),
  rec('recB', 'Bad Key Co', 'Active', 60, 'has space $(rm -rf /) key'),
  rec('recL', 'Lead Flo (inactive)', 'Inactive', 70, 'x|inactiveKeyEEEEEEEEEEEE'),
  rec('recD1', 'Dup One', 'Active', 80, 'x|dupKeyOneFFFFFFFFFFFFFF'),
  rec('recD2', 'Dup Two', 'Active', 80, 'x|dupKeyTwoGGGGGGGGGGGGGG'),
];
const ALL_SECRETS = [...Object.values(KEYS), 'x|someKeyDDDDDDDDDDDDDD', 'has space $(rm -rf /) key', 'x|inactiveKeyEEEEEEEEEEEE', 'x|dupKeyOneFFFFFFFFFFFFFF', 'x|dupKeyTwoGGGGGGGGGGGGGG'];
const fakeAt = (rows = ROWS) => ({ calls: [] as string[][], async list(_t: string, _f: string, fields: string[]) { this.calls.push(fields); return rows; } });
function io(tty = false) {
  const out: string[] = [], err: string[] = [];
  return { out, err, deps: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), stdoutIsTTY: tty } };
}
const noSecret = (text: string) => ALL_SECRETS.every((k) => !text.includes(k));
const tmpEnv = (text: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bkeys-')); const f = path.join(d, '.env'); fs.writeFileSync(f, text, { mode: 0o600 }); return f; };

test('sync plan: Active records only; a key needs an ID, a sane value, and one value per workspace', () => {
  const p = planKeys(ROWS);
  assert.deepEqual(p.ready.map((k) => `${k.teamId}:${k.name}`), ['12:Acme', '16:Human Marketing', '34:Twenty West Media']);
  assert.deepEqual(p.missing.map((m) => `${m.teamId ?? '-'}:${m.name}`).sort(), ['-:No ID Co', '50:No Key Co', '60:Bad Key Co', '80:Dup One / Dup Two'].sort());
  assert.ok(p.missing.every((m) => noSecret(m.why) && noSecret(m.name)));
});

test('sync dry run: names and IDs only, never a key; nothing written', async () => {
  const at = fakeAt(); const t = io(); const f = tmpEnv('A=1\n');
  const code = await bisonKeysSync({ at, engineKeys: { ws12: KEYS.acme, ws34: 'old-key-value-1234' }, ...t.deps }, { yes: false, envFile: f });
  assert.equal(code, 0);
  const text = [...t.out, ...t.err].join('\n');
  assert.ok(noSecret(text), 'no key value printed');
  assert.match(text, /Acme \(workspace 12\): on the engine already/);
  assert.match(text, /Twenty West Media \(workspace 34\): on the engine with a DIFFERENT key/);
  assert.match(text, /Human Marketing \(workspace 16\): not on the engine yet/);
  assert.match(text, /No Key Co \(workspace 50\): no key/);
  assert.ok(!/Lead Flo/.test(text), 'inactive clients are not listed');
  assert.equal(fs.readFileSync(f, 'utf8'), 'A=1\n');
  assert.deepEqual(at.calls[0], [WSF.name, WSF.id, WSF.status, WSF.key]);
});

test('sync --yes, .env writable here: lines replaced in place or added under one header; owner/mode kept; idempotent; nothing printed', async () => {
  const f = tmpEnv(`AIRTABLE_API_KEY=at\nEMAILBISON_KEY_DULCY=shared\nEMAILBISON_KEY_WS34=old-key-value-1234\nEMAILBISON_KEY_WS34=dup-line\nEMAILBISON_KEY_WS99=keep-me\nLAST=no-newline`);
  const t = io();
  assert.equal(await bisonKeysSync({ at: fakeAt(), engineKeys: {}, ...t.deps }, { yes: true, envFile: f }), 0);
  const env = fs.readFileSync(f, 'utf8');
  assert.equal(env, `AIRTABLE_API_KEY=at\nEMAILBISON_KEY_DULCY=shared\nEMAILBISON_KEY_WS34=${KEYS.twenty}\nEMAILBISON_KEY_WS99=keep-me\nLAST=no-newline\n\n${HEADER}\nEMAILBISON_KEY_WS12=${KEYS.acme}\nEMAILBISON_KEY_WS16=${KEYS.hm}\n`);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(noSecret([...t.out, ...t.err].join('\n')));
  assert.match(t.out.join('\n'), /2 added, 1 replaced, 0 unchanged/);
  // The engine reads them back as own keys.
  const parsed = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', ...Object.fromEntries(env.split('\n').filter((l) => /^[A-Z_0-9]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) } as NodeJS.ProcessEnv);
  assert.equal(ownKeyOf(parsed, 34), KEYS.twenty);
  assert.equal(ownKeyOf(parsed, 12), KEYS.acme);
  // A second run changes nothing.
  const again = mergeEnv(env, planKeys(ROWS).ready);
  assert.equal(again.text, env); assert.deepEqual([again.added, again.updated, again.same.sort()], [[], [], [12, 16, 34]]);
});

test('sync --yes, .env not reachable (Docker) and stdout is a terminal: refuses, prints no key, says the pipe command', async () => {
  const t = io(true);
  const code = await bisonKeysSync({ at: fakeAt(), engineKeys: {}, ...t.deps }, { yes: true, envFile: '/nonexistent/dir/.env' });
  assert.equal(code, 2);
  assert.deepEqual(t.out, [], 'nothing on stdout');
  assert.ok(noSecret(t.err.join('\n')));
  assert.match(t.err.join('\n'), /bison-keys-sync --yes \| sh -s -- \.env/);
});

test('sync --yes into a pipe: the script goes to stdout only; run by sh on the host it updates the .env and shows no key', async () => {
  const t = io(false);
  assert.equal(await bisonKeysSync({ at: fakeAt(), engineKeys: {}, ...t.deps }, { yes: true, envFile: '/opt/dulcy-os/engine/deploy/.env', forceScript: true }), 0);
  assert.ok(noSecret(t.err.join('\n')), 'the words for a person carry no key');
  const script = t.out.join('\n');
  assert.ok(script.startsWith('#!/bin/sh'));
  assert.ok(!script.includes('rm -rf'), 'a value with shell characters never gets in');
  const f = tmpEnv('A=1\nEMAILBISON_KEY_WS16=old-key-value-1234\n');
  const shown = execFileSync('sh', ['-s', '--', f], { input: script, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' });
  assert.ok(noSecret(shown));
  assert.equal(fs.readFileSync(f, 'utf8'), `A=1\n${HEADER}\nEMAILBISON_KEY_WS12=${KEYS.acme}\nEMAILBISON_KEY_WS16=${KEYS.hm}\nEMAILBISON_KEY_WS34=${KEYS.twenty}\n`);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600, 'mode kept');
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ['.env'], 'no temp file left');
  // Run twice: same file.
  execFileSync('sh', ['-s', '--', f], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.equal(fs.readFileSync(f, 'utf8').split(HEADER).length, 2, 'one header');
  assert.equal(fs.readFileSync(f, 'utf8').match(/EMAILBISON_KEY_WS16=/g)!.length, 1);
});

test('host script: a missing .env stops it; the default path is the server\'s', () => {
  const s = hostScript([{ teamId: 12, name: 'Acme', key: KEYS.acme } as WsKey]);
  assert.match(s, /f="\$\{1:-\/opt\/dulcy-os\/engine\/deploy\/\.env\}"/);
  assert.throws(() => execFileSync('sh', ['-s', '--', '/nonexistent/.env'], { input: s, stdio: ['pipe', 'pipe', 'pipe'] }));
});
