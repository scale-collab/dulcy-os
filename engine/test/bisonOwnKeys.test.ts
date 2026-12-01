// 2026-12-01: each workspace's own EmailBison key (EMAILBISON_KEY_WS<ID>). The shared key is switched between workspaces
// and n8n / Make move it mid-read, so EmailBison answered from the wrong workspace without an error (a Twenty West reply
// saved as Human Marketing's; campaign 607 filed under 34 and 16). Own key = no switch call; no own key = shared key, as
// before. Keys never reach logs, errors, results or a terminal. Fake EmailBison and fake Airtable only; fake keys only.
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
import { bisonFor, bisonForTeam, bisonKeyFor, canReach, createBisonClient, findCampaignWorkspace, isOwnKeyName, ownKeyOf } from '../src/providers/emailbison.js';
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
  Object.assign(bison, { ownKeys: { [OWN78]: 78 }, keyed: [], calls: [], currentTeam: 2, otherToolSwitches: false, listRace: {}, workspaces: [{ id: 2, name: 'Dulcy' }, { id: 78, name: 'The Marketing Cartel' }],
    campaigns: [c(1, 50, 1000, 40), c(7, 60, 1000, 50, 78), c(8, 30, 1000, 80, 78)] });
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
});

// ---------- the provider: which key, and whether it switches ----------
test('config: EMAILBISON_KEY_WS72 is parsed as the own key of workspace 72; a shared key name is not an own key', () => {
  const conf = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', EMAILBISON_KEY_DULCY: 'shared-key-1', EMAILBISON_KEY_WS72: 'own-key-72' } as NodeJS.ProcessEnv);
  assert.equal(ownKeyOf(conf, 72), 'own-key-72');
  assert.equal(ownKeyOf(conf, 2), undefined);
  assert.equal(ownKeyOf(conf, undefined), undefined);
  assert.ok(isOwnKeyName('ws72')); assert.ok(!isOwnKeyName('dulcy')); assert.ok(!isOwnKeyName('wsx'));
  assert.ok(canReach(conf, 'dulcy', 5), 'the shared key reaches any workspace');
  assert.ok(canReach({ emailBisonKeys: { ws72: 'k' } }, 'dulcy', 72));
  assert.ok(!canReach({ emailBisonKeys: { ws72: 'k' } }, 'dulcy', 5), 'no own key and no shared key = unreachable');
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

test('fallback: no own key = the shared key, switched before every call (unchanged)', async () => {
  const b = bisonForTeam(cfg(), 'dulcy', 2);
  assert.equal(b.keyMode, 'switch');
  assert.deepEqual((await b.listCampaigns()).map((x) => x.id), [1]);
  assert.deepEqual(bison.keyed, ['shared:2 POST /api/workspaces/switch-workspace', 'shared:2 GET /api/campaigns']);
  assert.equal(createBisonClient({ apiKey: 'k', baseUrl: bison.url }).keyMode, 'key');
});

test('bisonFor (builds, launches, top-ups, Echo, chat, stats): prefers the own key of the job\'s workspace ID, else the named key', async () => {
  const conf = cfg({ emailBisonTeams: { client: 78 } });
  assert.equal(bisonFor(conf, 'dulcy', 78).keyMode, 'own', 'workspace ID from the job');
  assert.equal(bisonFor(conf, 'client').keyMode, 'own', 'workspace ID from EMAILBISON_TEAM_<NAME>');
  assert.equal(bisonFor(conf, 'dulcy', 2).keyMode, 'switch');
  assert.ok(bisonKeyFor({ emailBisonKeys: { ws78: 'k' }, emailBisonTeams: {} }, 'client-without-a-named-key', 78), 'an own key is enough');
  assert.ok(!bisonKeyFor({ emailBisonKeys: { ws78: 'k' }, emailBisonTeams: {} }, 'client-without-a-named-key', 5));
  await bisonFor(conf, 'dulcy', 78).pauseCampaign(7);
  assert.equal(bison.campaigns.find((x) => x.id === 7)!.status, 'paused');
  assert.deepEqual(bison.keyed, ['own:78 PATCH /api/campaigns/7/pause']);
});

test('whereis: each workspace with its own key is asked with it', async () => {
  const found = await findCampaignWorkspace(cfg(), 'dulcy', 7, [2, 78]);
  assert.deepEqual(found.map((f) => f.teamId), [78]);
  assert.ok(bison.keyed.includes('own:78 GET /api/campaigns'));
  assert.ok(bison.keyed.includes('shared:2 POST /api/workspaces/switch-workspace'));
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
  const sw = createBisonClient({ apiKey: key, baseUrl: 'http://bison.invalid', teamId: 5, fetchImpl: echo });
  await assert.rejects(sw.listCampaigns(), (e: Error) => /refused to switch/.test(e.message) && !e.message.includes(key));
});

// ---------- the bounce check ----------
async function settle(conf: Config, id: number) {
  for (let i = 0; i < 10; i++) { await runOnce(db, conf); const j = await getJob(db, id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
  throw new Error('job did not settle');
}

test('bounce check (all): a workspace with its own key is read and paused with it, never switched; the others keep the shared key', { skip }, async () => {
  (bison as any).listRace = { 78: 2 }; // a shared-key read of 78 would be answered by workspace 2 (campaign 607's case)
  const q = await enqueue(db, { kind: 'bounce.check', recordId: 'bounce:all', input: { workspace: 'all' }, dryRun: false, maxAttempts: 3, deadlineMs: 60_000 });
  const j = await settle(cfg({ dryRun: false, liveStages: ['bounce.check'] }), Number(q.job.id));
  assert.equal(j.status, 'succeeded', j.error);
  assert.deepEqual(j.result.paused.map((p: any) => `${p.teamId}:${p.id}`).sort(), ['2:1', '78:7'], 'each campaign under its own workspace only');
  assert.deepEqual(j.result.watch.map((p: any) => `${p.teamId}:${p.id}`), ['78:8']);
  assert.equal(bison.campaigns.find((x) => x.id === 7)!.status, 'paused');
  assert.equal(bison.keyed.filter((k) => k.startsWith('own:78') && k.includes('switch-workspace')).length, 0, 'no switch call with the own key');
  assert.deepEqual([...new Set(bison.keyed.filter((k) => k.includes('switch-workspace')).map((k) => k.split(' ')[0]))], ['shared:2'], 'the shared key is switched only to workspace 2');
  assert.ok(bison.keyed.includes('own:78 PATCH /api/campaigns/7/pause'));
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
