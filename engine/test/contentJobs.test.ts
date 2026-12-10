// Content Center in the engine, step 1 (Alex 2026-12-07): Frame.io Sync and OpusClip Submit / Refresh as engine jobs.
// Fakes only: a local fake Airtable, a fake Frame.io / Adobe and a fake OpusClip. Nothing real is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { JobContext } from '../src/context.js';
import type { Job } from '../src/queue.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { XF, KL } from '../src/hq/content.js';
import { AIP_MESSAGE, runContentAction } from '../src/hq/contentActions.js';
import { CHANNEL_ROOT, CLIPS, JF, clipRows, contentFrameSyncStage, contentOpusRefreshStage, contentOpusSubmitStage, forwardStage, frameSyncFields, matchFolder, opusBody, pickVideo, sourceHasCaptions, submitRefusal, jobRecOf } from '../src/hq/contentJobs.js';
import { createOpusClip } from '../src/providers/opusclip.js';
import { _setFrameioFetch, frameioConnectFinish, frameioToken, pickAccount } from '../src/providers/frameio.js';
import { OAUTH_COOKIE, signValue } from '../src/hq/auth.js';
import { sealSecret } from '../src/instant/secrets.js';
import { PermanentError } from '../src/errors.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recVIDEO000000001';
const item = (id: string, name: string, type = 'folder', extra: Record<string, unknown> = {}) => ({ id, name, type, status: '', mediaType: '', viewUrl: '', downloadUrl: '', updatedAt: '', ...extra });

// ---------- pure ----------
test('content jobs: the full-video pass asks OpusClip for 16:9, no captions; shorts stay vertical', () => {
  const long = opusBody('long', 'https://f.io/x', 'T - Long-form Edit') as any;
  assert.deepEqual(long.renderPref, { layoutAspectRatio: 'landscape', enableCaption: false, enableEmoji: false, quickstartConfig: { enableRemoveFillerWords: true } });
  assert.deepEqual(long.curationPref, { skipCurate: true });
  const short = opusBody('short', 'https://f.io/x', 'T - Short Clips') as any;
  assert.equal(short.renderPref.layoutAspectRatio, 'portrait');
  assert.equal(short.conclusionActions, undefined, 'no callback to a webhook nobody listens on');
  // 2026-12-10: no AI headline card; OpusClip captions off when the source already has them (Raw finals only).
  assert.equal(short.curationPref.enableAutoHook, false);
  assert.equal(short.renderPref.enableCaption, true);
  assert.equal((opusBody('short', 'https://f.io/x', 'T', { captions: false }) as any).renderPref.enableCaption, false);
  assert.equal(short.brandTemplateId, 'preset-fancy-Karaoke');
  assert.equal(long.brandTemplateId, undefined);
  assert.equal(sourceHasCaptions('Alex Woung Raw', false), true); assert.equal(sourceHasCaptions('Alex Woung', false), false); assert.equal(sourceHasCaptions('Alex Woung Raw', true), false);
});

test('content jobs: the n8n guards, and the stage only moves forward', () => {
  const r = jobRecOf({ id: REC, fields: { [CF.title]: 'T', [XF.rawFolderUrl]: 'https://next.frame.io/project/p/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } });
  assert.equal(submitRefusal(r, 'long'), '');
  assert.match(submitRefusal({ ...r, opusProjectId: 'P1' }, 'long'), /already exists/);
  assert.match(submitRefusal({ ...r, route: 'Manual Editor' }, 'long'), /DaVinci/);
  assert.match(submitRefusal({ ...r, title: '' }, 'long'), /title/);
  assert.match(submitRefusal(r, 'short'), /Sync Frame.io/);
  assert.equal(submitRefusal({ ...r, finalAsset: 'https://x', finalId: 'F', finalFolder: 'https://x/f' }, 'short'), '');
  assert.match(submitRefusal({ ...r, finalAsset: 'https://x', finalId: 'F', finalFolder: 'https://x/f', shortState: 'Processing' }, 'short'), /already recorded/);
  // "Clip this video" (2026-12-07): short clips from the recording, no finished video needed.
  assert.equal(submitRefusal(r, 'short', true), '');
  assert.match(submitRefusal({ ...r, finalAsset: 'https://x', finalId: 'F' }, 'short', true), /Create short clips/);
  assert.match(submitRefusal({ ...r, shortProjectId: 'P1' }, 'short', true), /already recorded/);
  assert.match(submitRefusal({ ...r, route: 'Manual Editor' }, 'short', true), /DaVinci/);
  assert.equal(forwardStage('Recorded', 'Ready for Thumbnail'), 'Ready for Thumbnail');
  assert.equal(forwardStage('Published', 'Ready for Thumbnail'), null, 'n8n moved a published video back');
  assert.equal(forwardStage('Blocked', 'Recorded'), 'Recorded');
  assert.equal(forwardStage('', 'Scheduled to Record'), 'Scheduled to Record');
});

test('content jobs: folder matching, the video pick and the sync fields', () => {
  const kids = [item('1', '2026-12-04 - My Video'), item('2', 'Other')];
  assert.equal(matchFolder(kids, '2026-12-04 – my video!')?.id, '1');
  assert.throws(() => matchFolder([...kids, item('3', '2026 12 04 my video')], '2026-12-04 - My Video'), /Multiple/);
  assert.equal(matchFolder([item('r', 'raw')], 'Raw', true)?.id, 'r');
  assert.equal(pickVideo([item('a', 'notes.txt', 'file', { mediaType: 'text/plain' }), item('b', 'v.mp4', 'file', { mediaType: 'video/mp4' })])?.id, 'b');
  assert.equal(pickVideo([item('x', 'sub')]), null);
  const base = { folderName: 'F', rawUrl: 'https://r', finalUrl: 'https://f', created: false };
  const none = frameSyncFields({ stage: 'Script Ready', route: 'OpusClip', channel: 'Alex Woung' }, { ...base, raw: null, final: null });
  assert.equal(none[CF.stage], 'Scheduled to Record');
  assert.equal(none[XF.finalAssetId], null);
  const raw = frameSyncFields({ stage: 'Scheduled to Record', route: 'OpusClip', channel: 'Alex Woung' }, { ...base, raw: item('v', 'v.mp4', 'file'), final: null });
  assert.match(String(raw[XF.message]), /^Recording found/, 'HQ\'s recordingSynced reads this');
  const fin = frameSyncFields({ stage: 'Published', route: 'OpusClip', channel: 'Alex Woung' }, { ...base, raw: item('v', 'v', 'file'), final: item('fv', 'f.mp4', 'file', { downloadUrl: 'https://dl' }) });
  assert.equal(fin[CF.stage], undefined, 'never backwards');
  assert.equal(fin[XF.finalAssetId], 'fv');
  assert.equal(fin[XF.finalAssetUrl], 'https://dl');
});

test('content jobs: clip rows keep the best clips over the minimum, once each', () => {
  const c = (id: string, score: number | null) => ({ id, projectId: 'P', title: `t${id}`, score, text: 'hook', description: 'desc', hashtags: '#a #b', url: `https://opus/${id}`, durationSec: 30 });
  const out = clipRows(REC, 'P', [c('a', 90), c('b', 70), c('c', 99), c('c', 99), c('d', null)], 5, 85);
  assert.deepEqual(out.rows.map((r) => r[KL.opusId]), ['c', 'a']);
  assert.equal(out.rows[0][KL.status], 'Needs Review');
  assert.deepEqual(out.rows[0][KL.parent], [REC]);
  assert.equal(out.rows[0][KL.caption], 'desc\n\n#a #b');
  assert.equal(clipRows(REC, 'P', [c('a', 90), c('c', 99)], 1, null).rows.length, 1);
  assert.throws(() => clipRows(REC, 'P', [{ ...c('bad id!', 90) }], 5, 85), PermanentError);
  assert.throws(() => clipRows(REC, 'P', [{ ...c('a', 90), projectId: 'OTHER' }], 5, 85), /does not belong/);
});

test('opusclip provider: bearer key, project id, paged clips, a clear refusal', async () => {
  const calls: { url: string; auth: string; body: any }[] = [];
  const page = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${calls.length}_${i}`, projectId: 'P', viralityScore: 90, uriForExport: 'https://x' }));
  const f = (async (u: string, init?: RequestInit) => {
    calls.push({ url: String(u), auth: String((init?.headers as any)?.authorization), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(u).includes('clip-projects')) return new Response(JSON.stringify({ projectId: 'P123' }), { status: 200 });
    return new Response(JSON.stringify({ data: page(calls.length === 2 ? 100 : 3) }), { status: 200 });
  }) as unknown as typeof fetch;
  const o = createOpusClip({ apiKey: 'k', baseUrl: 'https://opus.test', fetchImpl: f });
  assert.equal(await o.submit({ videoUrl: 'https://f.io/x' }), 'P123');
  assert.equal(calls[0].auth, 'Bearer k');
  assert.equal((await o.clips('P')).length, 103);
  const bad = createOpusClip({ apiKey: 'k', baseUrl: 'https://opus.test', fetchImpl: (async () => new Response('{"message":"nope"}', { status: 401 })) as unknown as typeof fetch });
  await assert.rejects(bad.submit({}), /Check OPUSCLIP_API_KEY/);
  await assert.rejects(createOpusClip({ baseUrl: 'https://opus.test' }).submit({}), /OPUSCLIP_API_KEY/);
  assert.deepEqual(pickAccount([{ id: '1', name: 'Team' }, { id: '2', name: 'Alexander W' }]), { id: '2', name: 'Alexander W' });
});

// ---------- HQ buttons: engine path vs n8n path ----------
test('content buttons: with the engine on, the job is queued and the n8n field stays empty', async () => {
  const fields: Record<string, unknown> = { [CF.title]: 'T', [CF.ideaDecision]: 'Approved', [CF.script]: 'x', [XF.rawFolderUrl]: 'https://r', [XF.editingRoute]: 'OpusClip', [XF.message]: 'Recording found. Submit it to OpusClip for the long-form editing pass.' };
  const writes: Record<string, unknown>[] = [];
  const at = { async get() { return { id: REC, fields: { ...fields } }; }, async update(_t: string, _i: string, f: Record<string, unknown>) { writes.push(f); }, async list() { return []; } };
  const db = { query: async () => ({ rows: [] }) } as unknown as Db;
  const started: [string, string, unknown][] = [];
  let active: string | null = null;
  const engine = { start: async (k: any, id: string, input?: Record<string, unknown>) => { started.push([k, id, input]); return 'queued'; }, active: async () => active };
  const deps = (e?: typeof engine) => ({ at, db, cfg: {} as any, by: 'Alex', engine: e });
  const sync = await runContentAction(deps(engine), REC, 'syncFrame');
  assert.equal(sync.status, 200);
  const edit = await runContentAction(deps(engine), REC, 'editFull');
  assert.equal(edit.status, 200);
  assert.ok(edit.startEditor, 'Sienna\'s editor still starts');
  assert.deepEqual(started, [['content.frame_sync', REC, undefined]], 'Edit full video makes no OpusClip API project: Sienna edits in AI Producer (2026-12-07)');
  assert.deepEqual(writes, [{ [XF.message]: AIP_MESSAGE }], 'only the "submitted to AI Producer" note: no Content Automation Action, so n8n never starts');
  writes.length = 0;
  started.length = 0;
  const clip = await runContentAction(deps(engine), REC, 'clipRecording');
  assert.equal(clip.status, 200, String(clip.error));
  assert.deepEqual(started, [['content.opus_submit', REC, { pass: 'short', from: 'raw' }]], 'Clip this video: short clips from the recording');
  assert.equal(writes.length, 0);
  assert.equal((await runContentAction(deps(), REC, 'clipRecording')).status, 409, 'n8n path: refused (n8n would make a long-form project)');
  active = 'content.opus_submit';
  const busy = await runContentAction(deps(engine), REC, 'syncFrame');
  assert.equal(busy.status, 409);
  assert.match(String(busy.error), /Sending to OpusClip is still running/);
  const n8n = await runContentAction(deps(), REC, 'syncFrame');
  assert.equal(n8n.status, 200);
  assert.deepEqual(writes, [{ [XF.action]: 'Sync Frame.io' }], 'engine off: the n8n path, unchanged');
});

test('config: CONTENT_ENGINE=on is the one switch (the jobs run live)', () => {
  const on = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', CONTENT_ENGINE: 'on' } as NodeJS.ProcessEnv);
  assert.equal(on.contentEngine, true);
  assert.ok(on.liveStages.includes('content.opus_submit'));
  const off = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv);
  assert.equal(off.contentEngine, false);
  assert.ok(!off.liveStages.includes('content.opus_submit'));
});

// ---------- the jobs end to end, with fakes ----------
let db: Db;
let air: http.Server;
let airUrl = '';
let tables: Record<string, Record<string, Record<string, unknown>>>;
let created: Record<string, unknown>[];
before(async () => {
  if (skip) return;
  db = createPool(url!);
  await migrate(db);
  air = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      const parts = u.pathname.split('/').filter(Boolean); // v0, base, table, [id]
      const t = parts[2], id = parts[3];
      const body = raw ? JSON.parse(raw) : null;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && id) { res.end(JSON.stringify({ id, fields: tables[t]?.[id] ?? {} })); return; }
      if (req.method === 'PATCH') { for (const r of body.records) Object.assign(tables[t][r.id], r.fields); res.end(JSON.stringify({ records: body.records })); return; }
      if (req.method === 'POST') { const rid = `recNEW${String(created.length).padStart(11, '0')}`; created.push(body.records[0].fields); res.end(JSON.stringify({ records: [{ id: rid, fields: body.records[0].fields }] })); return; }
      if (req.method === 'GET') {
        const only = (u.searchParams.get('filterByFormula') ?? '').match(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/)?.[1];
        res.end(JSON.stringify({ records: only && tables[t]?.[only] ? [{ id: only, fields: tables[t][only] }] : [] })); return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => air.listen(0, '127.0.0.1', () => r()));
  airUrl = `http://127.0.0.1:${(air.address() as AddressInfo).port}`;
});
after(async () => { _setFrameioFetch(undefined); if (skip) return; air.close(); await db.end(); });

function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', CONTENT_ENGINE: 'on',
    AIRTABLE_API_KEY: 'k', AIRTABLE_BASE_URL: airUrl, FRAMEIO_CLIENT_ID: 'cid', FRAMEIO_CLIENT_SECRET: 'csec', FRAMEIO_IMS_URL: 'https://ims.test', FRAMEIO_API_URL: 'https://frame.test/v4',
    OPUSCLIP_API_KEY: 'ok', OPUSCLIP_API_URL: 'https://opus.test' } as NodeJS.ProcessEnv) };
}
async function ctxFor(kind: string, input: Record<string, unknown> = {}) {
  await db.query(`DELETE FROM jobs WHERE kind=$1 AND record_id=$2`, [kind, REC]);
  const job = (await db.query(`INSERT INTO jobs (kind, record_id, input, dry_run, status, attempts, max_attempts) VALUES ($1,$2,$3,false,'running',1,1) RETURNING *`, [kind, REC, input])).rows[0] as Job;
  return new JobContext(db, cfg(), job);
}

/** A fake Frame.io + Adobe: folders by id, records what was made. */
function fakeFrame(tree: Record<string, any[]>) {
  const log: { method: string; url: string; body: any }[] = [];
  let n = 0;
  _setFrameioFetch((async (u: string, init?: RequestInit) => {
    const body = init?.body ? (String(init.body).startsWith('{') ? JSON.parse(String(init.body)) : String(init.body)) : null;
    const method = init?.method ?? 'GET';
    log.push({ method, url: String(u), body });
    const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
    if (String(u).startsWith('https://ims.test/ims/token/v3')) return ok({ access_token: `at${++n}`, expires_in: 3600, refresh_token: 'rt-rotated' });
    if (String(u).includes('/accounts?')) return ok({ data: [{ id: 'ACC', name: 'Alexander Woung' }] });
    const kids = String(u).match(/folders\/([^/]+)\/children/);
    if (kids) return ok({ data: tree[kids[1]] ?? [], links: {} });
    const mk = String(u).match(/folders\/([^/]+)\/folders$/);
    if (mk && method === 'POST') { const id = `new-${body.data.name}-${++n}`; (tree[mk[1]] ??= []).push({ id, name: body.data.name, type: 'folder' }); return ok({ data: { id, name: body.data.name, type: 'folder' } }); }
    if (String(u).includes('/shares')) return ok({ data: { short_url: 'https://f.io/SHARE' } });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch);
  return log;
}
async function connectFrame() {
  await db.query(`INSERT INTO hq_frameio (id, sealed_token, account_id, account_name) VALUES (1,$1,'ACC','Alexander Woung') ON CONFLICT (id) DO UPDATE SET sealed_token=EXCLUDED.sealed_token, account_id='ACC'`, [sealSecret('x'.repeat(40), 'frameio', 'rt-1')]);
}

test('frame.io: connect checks the owner and the state, keeps the token sealed; a refresh saves a rotated token', { skip }, async () => {
  fakeFrame({});
  const c = cfg();
  await db.query(`DELETE FROM hq_frameio`);
  const owner = (await db.query(`INSERT INTO hq_users (email, name, role, password_hash) VALUES ('fio-owner@test','Alex','owner','x') ON CONFLICT (email) DO UPDATE SET role='owner' RETURNING id`)).rows[0].id;
  const cookieFor = (state: string, uid: number) => `${OAUTH_COOKIE}=${signValue(c.hqSessionSecret!, `${state}:${Date.now()}:frameio:${uid}`)}`;
  const bad = await frameioConnectFinish(db, c, new URLSearchParams({ state: 'other', code: 'x' }), cookieFor('st', owner));
  assert.equal(bad.ok, false);
  const good = await frameioConnectFinish(db, c, new URLSearchParams({ state: 'st', code: 'abc' }), cookieFor('st', owner));
  assert.deepEqual(good, { ok: true, message: 'Frame.io connected: Alexander Woung' });
  const row = (await db.query(`SELECT sealed_token, account_id FROM hq_frameio WHERE id=1`)).rows[0];
  assert.equal(row.account_id, 'ACC');
  assert.ok(!String(row.sealed_token).includes('rt-rotated'), 'sealed, never plain');
  _setFrameioFetch(undefined); fakeFrame({}); // clears the in-memory token
  assert.match(await frameioToken(db, c), /^at\d+$/);
});

test('content.frame_sync: makes the missing folders, finds the recording, writes the links and the message', { skip }, async () => {
  await connectFrame();
  const root = CHANNEL_ROOT['Alex Woung'];
  const tree: Record<string, any[]> = { [root]: [{ id: 'VID', name: '2026-12-04 - My Video', type: 'folder' }], VID: [{ id: 'RAW', name: 'Raw', type: 'folder', view_url: 'https://next.frame.io/raw' }], RAW: [{ id: 'FILE1', name: 'rec.mp4', type: 'file', media_type: 'video/mp4' }] };
  const log = fakeFrame(tree);
  tables = { [CONTENT]: { [REC]: { [CF.title]: 'My Video', [CF.date]: '2026-12-04', [CF.channel]: 'Alex Woung', [CF.stage]: 'Scheduled to Record' } } };
  const out = await contentFrameSyncStage(await ctxFor('content.frame_sync'));
  assert.equal(out.raw, true);
  const f = tables[CONTENT][REC];
  assert.equal(f[XF.rawFolderUrl], 'https://next.frame.io/raw');
  assert.match(String(f[XF.finalFolderUrl]), /^https:\/\/next\.frame\.io\/project\/4dc8ec5f-18e7-4e31-be46-96851ff020c7\/new-Final-/);
  assert.equal(f[CF.stage], 'Recorded');
  assert.match(String(f[XF.message]), /^Recording found/);
  assert.equal(log.filter((x) => x.method === 'POST' && x.url.includes('/folders/VID/folders')).length, 1, 'only Final was missing');
});

test('content.opus_submit: one 16:9 project from a share link, the id saved; a second run never pays again', { skip }, async () => {
  await connectFrame();
  fakeFrame({ RAWF: [{ id: 'FILE1', name: 'rec.mp4', type: 'file', media_type: 'video/mp4' }] });
  tables = { [CONTENT]: { [REC]: { [CF.title]: 'My Video', [CF.channel]: 'Alex Woung', [XF.editingRoute]: 'OpusClip', [XF.rawFolderUrl]: 'https://next.frame.io/project/4dc8ec5f-18e7-4e31-be46-96851ff020c7/aaaaaaaa-0000-0000-0000-00000000000a' } } };
  // The folder id is the last UUID in the link: map it to the fake tree.
  fakeFrame({ 'aaaaaaaa-0000-0000-0000-00000000000a': [{ id: 'FILE1', name: 'rec.mp4', type: 'file', media_type: 'video/mp4' }] });
  const opusCalls: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, init?: any) => {
    if (String(u).startsWith('https://opus.test')) { opusCalls.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ projectId: 'PLONG' }), { status: 200 }); }
    return realFetch(u, init);
  }) as typeof fetch;
  try {
    await db.query(`DELETE FROM receipts WHERE receipt_key LIKE 'rec:content.opus_submit:${REC}:%'`);
    const out = await contentOpusSubmitStage(await ctxFor('content.opus_submit', { pass: 'long' }));
    assert.equal(out.projectId, 'PLONG');
    assert.equal(opusCalls.length, 1);
    assert.equal(opusCalls[0].videoUrl, 'https://f.io/SHARE');
    assert.equal(opusCalls[0].renderPref.layoutAspectRatio, 'landscape');
    assert.equal(opusCalls[0].renderPref.enableCaption, false);
    const f = tables[CONTENT][REC];
    assert.equal(f[XF.opusProjectId], 'PLONG');
    assert.match(String(f[XF.message]), /^Long-form edit project created in OpusClip/, 'HQ\'s longFormSubmitted reads this');
    // Pressed again: refused (a project exists), and the failure is written on the video, nothing paid.
    await assert.rejects(contentOpusSubmitStage(await ctxFor('content.opus_submit', { pass: 'long' })), /already exists/);
    assert.equal(opusCalls.length, 1);
    assert.match(String(tables[CONTENT][REC][XF.error]), /^Sending the full video to OpusClip failed: A long-form project already exists/);
  } finally { globalThis.fetch = realFetch; }
});

test('content.opus_refresh: quiet while OpusClip is still working, then imports the best clips once', { skip }, async () => {
  const realFetch = globalThis.fetch;
  let clips: any[] = [];
  globalThis.fetch = (async (u: any, init?: any) => {
    if (String(u).startsWith('https://opus.test')) return new Response(JSON.stringify({ data: clips }), { status: 200 });
    return realFetch(u, init);
  }) as typeof fetch;
  try {
    created = [];
    const base = { [CF.title]: 'My Video', [CF.stage]: 'Ready for Thumbnail', [XF.finalAssetId]: 'FIN', [XF.shortProjectId]: 'PS', [XF.shortSourceAssetId]: 'FIN', [XF.shortJobState]: 'Processing', [JF.minimumClipScore]: 80, [JF.requestedClipCount]: 2 };
    tables = { [CONTENT]: { [REC]: { ...base } }, [CLIPS]: {} };
    const quiet = await contentOpusRefreshStage(await ctxFor('content.opus_refresh', { auto: true }));
    assert.equal(quiet.imported, 0);
    assert.equal(tables[CONTENT][REC][XF.message], undefined, 'the automatic check writes nothing while clips are being made');
    clips = [{ id: 'c1', projectId: 'PS', viralityScore: 95, title: 'One' }, { id: 'c2', projectId: 'PS', viralityScore: 60 }, { id: 'c3', projectId: 'PS', viralityScore: 88 }, { id: 'c4', projectId: 'PS', viralityScore: 99 }];
    const out = await contentOpusRefreshStage(await ctxFor('content.opus_refresh'));
    assert.equal(out.imported, 2);
    assert.deepEqual(created.map((c) => c[KL.opusId]), ['c4', 'c1']);
    const f = tables[CONTENT][REC];
    assert.equal(f[XF.shortJobState], 'Clips Ready');
    assert.equal(f[CF.stage], 'Ready for Clips');
    assert.match(String(f[XF.message]), /^3 qualifying OpusClip clips available for review; 2 newly imported\./);
  } finally { globalThis.fetch = realFetch; }
});

test('clean copy for clips: found by name, never the finished video', async () => {
  const { isCleanCopy, pickClean } = await import('../src/hq/contentJobs.js');
  assert.equal(isCleanCopy('Pay - clean for clips.mp4'), true);
  assert.equal(isCleanCopy('Pay no captions.mp4'), true);
  assert.equal(isCleanCopy('Pay Review 03 Captions.mp4'), false);
  const f = (id: string, name: string) => ({ id, name, type: 'file', mediaType: 'video/mp4', status: '', createdAt: '', viewUrl: '', downloadUrl: '' }) as any;
  assert.equal(pickClean([f('a', 'Pay.mp4'), f('b', 'Pay - clean for clips.mp4')], 'a')?.id, 'b');
  assert.equal(pickClean([f('a', 'Pay.mp4')], 'a'), null);
});

test('unchecked clip: Needs Review with no Sienna QA note', async () => {
  const { uncheckedClip } = await import('../src/hq/contentJobs.js');
  assert.equal(uncheckedClip({ status: 'Needs Review', notes: '' }), true);
  assert.equal(uncheckedClip({ status: 'Needs Review', notes: 'Sienna QA: passed 17/17' }), false);
  assert.equal(uncheckedClip({ status: 'Rejected', notes: '' }), false);
});
