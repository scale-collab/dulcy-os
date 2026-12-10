// HQ Content round 5: every Content Center button as an HQ button, done the Content Center's way
// (the same Content Automation Action value, the same n8n webhook with the same body, the same field
// writes), Distribution per platform (approve never schedules; Schedule is its own press), the posted
// stats, and the guards: owner only, same-origin writes, one automation at a time. Airtable and fetch
// are fakes: no webhook is fired, nothing is posted or scheduled.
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
import { applyTaskLink } from '../src/hq/taskLink.js';
import { editorView } from '../src/hq/contentEditor.js';
import { upsertUser } from '../src/hq/auth.js';
import { nyWallToUtc } from '../src/hq/urgentCalls.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { XF, _resetContentCache, videoOf, videoSteps } from '../src/hq/content.js';
import { AF, DF, DISTRIBUTION, HOOKS, _resetHookCache, buildYouTubeDescription, hookUrl, longFormSubmitted, postSlots, recordingSynced, AIP_MESSAGE, postUrlOk, shortJob, typefullyPosts, typefullyPublish } from '../src/hq/contentActions.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const rec = (n: string) => `recCONTENT${n.padStart(7, '0')}`;
const drec = (n: string) => `recDRAFT${n.padStart(9, '0')}`;
const MAIN = 'Alex Woung', RAW = 'Alex Woung Raw';
const HOOK = (k: string) => `https://n8n.test/webhook/${k.toLowerCase()}`;

// ---------- pure: the steps carry the HQ buttons, never a Content Center link ----------
test('content r5: each step\'s button is the HQ version of the Content Center button', () => {
  const now = Date.parse('2026-11-26T15:00:00Z');
  const steps = (f: Record<string, unknown>) => videoSteps(videoOf({ id: rec('1'), fields: { [CF.title]: 'T', [CF.channel]: MAIN, [CF.ideaDecision]: 'Approved', [CF.script]: 'x', ...f } }, new Set([rec('1')])), [], { gamma: '', gammaUrl: '', hasPrep: true, writing: false, scriptError: '', now, posted: '' });
  const next = (f: Record<string, unknown>) => { const s = steps(f).find((x) => x.state === 'now' && !x.optional)!; return [s.key, s.where, s.buttons.filter((b) => b.kind === 'run').map((b) => b.run)]; };
  const base = { [XF.rawFolderUrl]: 'https://f.io/raw', [XF.finalFolderUrl]: 'https://f.io/final' };
  assert.deepEqual(next({}), ['folder', 'hq', ['setupFrame']]);
  assert.deepEqual(next(base), ['record', 'byHand', ['syncFrame', 'routeDavinci']], 'OpusClip is the default route; DaVinci stays a hand pick (Alex 2026-12-09)');
  assert.deepEqual(next({ ...base, [XF.editingRoute]: 'OpusClip', [XF.message]: 'Recording found' }), ['edit', 'hq', ['editFull', 'clipRecording', 'routeDavinci']], 'two choices: edit the full video, or clip it (2026-12-07)');
  // "Clip this video": clips straight from the recording; the full-edit and YouTube steps are not needed.
  const clipsOnly = { ...base, [XF.editingRoute]: 'OpusClip', [CF.stage]: 'Recorded', [XF.shortProjectId]: 'P9', [XF.shortSourceAssetId]: 'RAW1', [XF.shortJobState]: 'Processing', [XF.message]: 'Short-clips project created in OpusClip from the recording (clips only, no full edit). Waiting for clips.' };
  assert.deepEqual(next(clipsOnly), ['clips', 'hq', ['refreshClips']]);
  const done = steps(clipsOnly);
  for (const k of ['edit', 'thumbnail', 'details', 'youtube']) assert.equal(done.find((x) => x.key === k)!.state, 'done', `${k}: not needed when clips only`);
  assert.match(done.find((x) => x.key === 'youtube')!.text, /Not needed: clips only/);
  // 2026-12-07 end-to-end test: n8n overwrites "Recording found" once the project is made; the page used to go back to "Sync Frame.io".
  assert.deepEqual(next({ ...base, [XF.editingRoute]: 'OpusClip', [CF.stage]: 'Recorded', [XF.message]: 'Long-form edit project created in OpusClip. Complete the full edit, export it, upload it to the Frame.io Final folder, then Sync Frame.io.' }),
    ['edit', 'sienna', ['askEditor', 'syncFrame']]);
  assert.deepEqual(next({ ...base, [XF.editingRoute]: 'Manual Editor', [CF.stage]: 'Recorded' }), ['edit', 'byHand', ['syncFrame', 'routeOpus']], 'DaVinci route: by hand, then Sync Frame.io');
  const fin = { ...base, [XF.finalAssetUrl]: 'https://f.io/v', [CF.stage]: 'Editing' };
  assert.deepEqual(next(fin), ['thumbnail', 'hq', ['thumbnail']]);
  assert.deepEqual(next({ ...fin, [XF.finalThumbnailUrl]: 'https://f.io/t', [XF.thumbnailStatus]: 'Needs Review' }), ['thumbnail', 'hq', ['thumbnailApprove', 'thumbnailRevise', 'thumbnail']]);
  const thumbOk = { ...fin, [XF.finalThumbnailUrl]: 'https://f.io/t', [XF.thumbnailStatus]: 'Approved' };
  assert.deepEqual(next(thumbOk), ['details', 'hq', ['youtubeDetails']]);
  const details = { ...thumbOk, [CF.ytTitle]: 'T', [XF.youtubeDescription]: 'D' };
  assert.deepEqual(next(details), ['youtube', 'hq', ['youtubeUpload', 'youtubeUrl', 'thumbnail']], 'review, then Upload to YouTube (2026-12-07)');
  assert.deepEqual(next({ ...details, [XF.youtubeUpload]: 'queued:public' }), ['youtube', 'sienna', ['youtubeUploadCancel']]);
  assert.deepEqual(next({ ...details, [XF.youtubeUpload]: 'uploading' }), ['youtube', 'sienna', ['youtubeUrl']]);
  const failed = steps({ ...details, [XF.youtubeUpload]: 'failed: BLOCKED login' }).find((x) => x.key === 'youtube')!;
  assert.deepEqual([failed.buttons[0].label, failed.text.includes('BLOCKED login')], ['Upload again', true]);
  assert.match(steps({ ...details, [XF.youtubeUpload]: 'queued:schedule:2099-01-05T18:00:00.000Z' }).find((x) => x.key === 'youtube')!.text, /scheduled for Mon, 1\/5, 1:00 PM ET/);
  const onYt = { ...thumbOk, [XF.youtubeUrl]: 'https://youtu.be/KYb_fCs1klg', [XF.publishingStatus]: 'Published' };
  assert.deepEqual(next(onYt), ['clips', 'hq', ['syncFrame']], 'no final asset id yet: Sync Frame.io first');
  assert.deepEqual(next({ ...onYt, [XF.finalAssetId]: 'A1' }), ['clips', 'hq', ['shortClips']]);
  assert.deepEqual(next({ ...onYt, [XF.finalAssetId]: 'A1', [XF.shortProjectId]: 'P', [XF.shortSourceAssetId]: 'A1' }), ['clips', 'hq', ['refreshClips']]);
  const clips = { ...onYt, [XF.finalAssetId]: 'A1', [XF.shortProjectId]: 'P', [XF.shortSourceAssetId]: 'A1', [XF.clips]: ['recCLIP0000000001'] };
  assert.deepEqual(next(clips), ['posts', 'hq', ['postsBrief']]);
  assert.deepEqual(next({ ...clips, [XF.distributionChannels]: ['Instagram'] }), ['posts', 'hq', ['posts', 'postsBrief']]);
  assert.deepEqual(next({ ...clips, [XF.distributionChannels]: ['Instagram'], [XF.action]: 'Generate Distribution Pack' }), ['posts', 'hq', ['postsRetry']]);
  const last = steps({ ...clips, [XF.distributionChannels]: ['Instagram'], [XF.distributionStatus]: 'Drafts Ready' }).find((x) => x.state === 'now')!;
  assert.deepEqual([last.key, last.buttons.map((b) => b.kind)], ['approve', ['distribution']]);
  // The script step offers the Content Center's "Generate script" (n8n) next to "Ask Sienna now".
  const noScript = videoSteps(videoOf({ id: rec('2'), fields: { [CF.title]: 'T', [CF.channel]: RAW, [CF.ideaDecision]: 'Approved' } }, new Set()), [], { gamma: '', gammaUrl: '', hasPrep: false, writing: false, scriptError: '', now, posted: '' });
  assert.deepEqual(noScript.find((x) => x.key === 'script')!.buttons.map((b) => b.run ?? b.kind), ['script', 'skipScript'], 'Generate script or Skip script (2026-12-04)');
  for (const f of [{}, base, fin, thumbOk, onYt, clips]) assert.equal(JSON.stringify(steps(f)).includes('contentCenter'), false, 'no "Open the Content Center" button left');
});

test('content r5: short-clips identity, post links per platform, the YouTube template (ported)', () => {
  assert.deepEqual(shortJob({ shortProjectId: '', shortState: '', shortSourceId: '', finalId: 'A' }), { submitted: false, sourceMatches: false, projectId: '', blocked: false });
  assert.equal(shortJob({ shortProjectId: 'P', shortState: '', shortSourceId: 'B', finalId: 'A' }).blocked, true, 'another final video');
  assert.equal(shortJob({ shortProjectId: 'P', shortState: 'Error', shortSourceId: 'A', finalId: 'A' }).blocked, true);
  assert.equal(postUrlOk('Reddit', 'https://www.reddit.com/r/coldemail/comments/x'), true);
  assert.equal(postUrlOk('Reddit', 'https://reddit.com/user/x'), false);
  assert.equal(postUrlOk('X', 'https://x.com/alexwoung/status/1'), true);
  assert.equal(postUrlOk('LinkedIn', 'https://www.linkedin.com/posts/alex-1'), true);
  assert.equal(postUrlOk('Instagram', 'https://www.instagram.com/reel/abc/'), true);
  assert.equal(postUrlOk('TikTok', 'https://www.tiktok.com/@alex/video/1'), true);
  assert.equal(postUrlOk('TikTok', 'http://www.tiktok.com/@alex/video/1'), false, 'https only');
  assert.equal(postUrlOk('YouTube Shorts', 'https://youtube.com/shorts/abc'), true);
  assert.match(buildYouTubeDescription(RAW, 'T', 'One. Two. Three. Four.', ''), /^One\.\s+Two\.\s+Three\.\n\n———\n\nConnect with me/);
  assert.match(buildYouTubeDescription(MAIN, 'T', '', '0:00 Intro'), /^This is one part of building a predictable growth system[\s\S]*Chapters:\n0:00 Intro/);
});

test('content r5: webhook URL from CONTENT_HOOK_<NAME>, else read once from n8n; none = 503, nothing sent', async () => {
  _resetHookCache();
  const calls: string[] = [];
  const f = (async (u: string) => { calls.push(String(u)); return new Response(JSON.stringify({ nodes: [{ type: 'n8n-nodes-base.webhook', name: 'Script Webhook', parameters: { path: 'abc-123' } }] }), { status: 200 }); }) as unknown as typeof fetch;
  const base = { contentHooks: {}, contentWebhookBase: 'https://n8n.example', n8nApiKey: '', n8nBaseUrl: 'http://n8n.local' };
  assert.equal(await hookUrl({ ...base, contentHooks: { SCRIPT: 'https://set.example/webhook/s' } }, 'script', f), 'https://set.example/webhook/s');
  await assert.rejects(hookUrl(base, 'script', f), (e: any) => e.status === 503 && /CONTENT_HOOK_SCRIPT/.test(e.message));
  assert.equal(await hookUrl({ ...base, n8nApiKey: 'k' }, 'script', f), 'https://n8n.example/webhook/abc-123');
  assert.equal(await hookUrl({ ...base, n8nApiKey: 'k' }, 'script', f), 'https://n8n.example/webhook/abc-123');
  assert.deepEqual(calls, [`http://n8n.local/api/v1/workflows/${HOOKS.script.workflow}`], 'read once (cached), the workflow the Content Center calls');
  _resetHookCache();
});

// ---------- the API ----------
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: [string, string, Record<string, unknown>][];
let fetches: { url: string; body: any }[];
let answer: (url: string, body: any) => { status: number; body?: unknown };
const asRow = (table: string, id: string) => ({ id, fields: { ...tables[table][id] } });
const at = {
  async list(table: string, formula: string) {
    let rows = Object.keys(tables[table] ?? {}).map((id) => asRow(table, id));
    const only = [...formula.matchAll(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/g)].map((m) => m[1]);
    if (only.length) rows = rows.filter((r) => only.includes(r.id));
    if (formula.includes('LAST_MODIFIED_TIME')) rows = [];
    return rows;
  },
  async get(table: string, id: string) { return tables[table]?.[id] ? asRow(table, id) : null; },
  async create() { throw new Error('HQ content never creates records'); },
  async update(t: string, id: string, f: Record<string, unknown>) { writes.push([t, id, f]); Object.assign(tables[t][id], f); },
};
const fakeFetch = (async (u: string, init?: RequestInit) => {
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  fetches.push({ url: String(u), body });
  const a = answer(String(u), body);
  return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status });
}) as unknown as typeof fetch;
const HOOK_ENV = Object.fromEntries(Object.values(HOOKS).map((h) => [`CONTENT_HOOK_${h.env}`, HOOK(h.env)]));
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ...HOOK_ENV } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined };
}
interface Res { status: number; body: any; text: string }
function call(p: string, opts: { cookie?: string; body?: unknown; origin?: string | null } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const origin = opts.origin === undefined ? `https://127.0.0.1:${port}` : opts.origin;
    const req = http.request({ host: '127.0.0.1', port, method: data ? 'POST' : 'GET', path: p, headers: { host: `127.0.0.1:${port}`, ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(data ? { 'content-type': 'application/json', ...(origin ? { origin } : {}) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, text }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
function login(email: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, origin: `https://127.0.0.1:${port}`, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? ''));
    });
    req.on('error', reject); req.write(JSON.stringify({ email, password: PW })); req.end();
  });
}
before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqcontent5-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir, fetchImpl: fakeFetch });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  tables = {}; writes = []; fetches = []; _resetContentCache(); _resetHookCache();
  answer = () => ({ status: 202, body: { success: true, accepted: true } });
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_content_log, hq_content_posts RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});

const approved = { [CF.ideaDecision]: 'Approved', [CF.script]: 'the script', [CF.stage]: 'Script' };
function fixtures() {
  tables[CONTENT] = {
    [rec('NEW')]: { [CF.title]: 'New, no folder', [CF.channel]: MAIN, ...approved },
    [rec('SYNCED')]: { [CF.title]: 'Recorded, OpusClip', [CF.channel]: MAIN, ...approved, [XF.rawFolderUrl]: 'https://f.io/r', [XF.editingRoute]: 'OpusClip', [XF.message]: 'Recording found.' },
    [rec('FINAL')]: { [CF.title]: 'Final in Frame.io', [CF.channel]: RAW, ...approved, [CF.description]: 'One. Two. Three. Four.', [XF.rawFolderUrl]: 'https://f.io/r', [XF.finalAssetUrl]: 'https://f.io/v', [XF.finalAssetId]: 'A1', [XF.finalThumbnailUrl]: 'https://f.io/t', [XF.thumbnailStatus]: 'Needs Review' },
    [rec('CLIPS')]: { [CF.title]: 'Clips made', [CF.channel]: MAIN, ...approved, [XF.finalAssetUrl]: 'https://f.io/v', [XF.finalAssetId]: 'A1', [XF.shortProjectId]: 'P1', [XF.shortSourceAssetId]: 'A1', [XF.youtubeUrl]: 'https://youtu.be/KYb_fCs1klg', [XF.clips]: ['recCLIP0000000001'], [XF.distributionChannels]: ['Instagram', 'Reddit'], [XF.distributionRecords]: [drec('IG'), drec('RD'), drec('NL')] },
    [rec('BUSY')]: { [CF.title]: 'Automation running', [CF.channel]: MAIN, ...approved, [XF.action]: 'Sync Frame.io' },
    [rec('IDEA')]: { [CF.title]: 'Idea waiting', [CF.channel]: MAIN, [CF.ideaDecision]: 'Needs Review' },
    [rec('OTHER')]: { [CF.title]: 'Other video', [CF.channel]: MAIN, ...approved },
  };
  tables[DISTRIBUTION] = {
    [drec('IG')]: { [DF.parent]: [rec('CLIPS')], [DF.clip]: ['recCLIP0000000001'], [DF.platform]: 'Instagram', [DF.outputType]: 'Reel', [DF.title]: 'IG reel', [DF.body]: 'Caption text', [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft' },
    [drec('RD')]: { [DF.parent]: [rec('CLIPS')], [DF.platform]: 'Reddit', [DF.outputType]: 'Discussion Draft', [DF.title]: 'Reddit post', [DF.body]: 'Body', [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft' },
    [drec('NL')]: { [DF.parent]: [rec('CLIPS')], [DF.platform]: 'Newsletter', [DF.outputType]: 'Dulcy Newsletter', [DF.title]: 'Newsletter', [DF.body]: 'Hi', [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft' },
    [drec('ELSE')]: { [DF.parent]: [rec('OTHER')], [DF.platform]: 'X', [DF.outputType]: 'Post', [DF.title]: 'Other X', [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft' },
  };
}
const runIt = (cookie: string, id: string, action: string, extra: Record<string, unknown> = {}) => call(`/hq/api/content/items/${id}/run`, { cookie, body: { action, ...extra } });

test('content r5 API: owner only (members 403 on every new route), same-origin writes; nothing written or sent', { skip }, async () => {
  fixtures();
  const josh = await login('josh@dulcy.io');
  const routes: [string, unknown][] = [[`/hq/api/content/items/${rec('NEW')}`, undefined], [`/hq/api/content/items/${rec('NEW')}/run`, { action: 'setupFrame' }],
    [`/hq/api/content/items/${rec('CLIPS')}/posted`, { slot: 'TikTok', url: 'https://www.tiktok.com/@a/video/1' }], [`/hq/api/content/drafts/${drec('IG')}`, { verdict: 'approve' }], [`/hq/api/content/drafts/${drec('IG')}/schedule`, { at: '2099-01-01T15:00:00Z' }]];
  for (const [p, body] of routes) {
    assert.equal((await call(p, { body })).status, 401, `${p} needs a session`);
    assert.equal((await call(p, { cookie: josh, body })).status, 403, `${p} is the owner's`);
  }
  const alex = await login('alex@dulcy.io');
  assert.equal((await call(`/hq/api/content/items/${rec('NEW')}/run`, { cookie: alex, body: { action: 'setupFrame' }, origin: 'https://evil.example' })).status, 403, 'cross-site refused');
  assert.equal((await call(`/hq/api/content/items/${rec('NEW')}/run`, { cookie: alex, body: { action: 'setupFrame' }, origin: null })).status, 403, 'no Origin refused');
  assert.equal((await runIt(alex, rec('NEW'), 'deleteEverything')).status, 400, 'only the known buttons');
  assert.deepEqual([writes, fetches], [[], []]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hq_content_log')).rows[0].n, 0);
});

test('content r5 API: field buttons write the Content Center\'s exact values (Content Automation Action, Editing Route, Thumbnail Status, YouTube URL, brief)', { skip }, async () => {
  fixtures();
  const alex = await login('alex@dulcy.io');
  const one = async (id: string, action: string, extra: Record<string, unknown> = {}) => {
    writes = []; const r = await runIt(alex, id, action, extra); assert.equal(r.status, 200, `${action}: ${r.text}`);
    assert.deepEqual(fetches, [], `${action} fires no webhook`); return writes;
  };
  assert.deepEqual(await one(rec('NEW'), 'setupFrame'), [[CONTENT, rec('NEW'), { [XF.action]: 'Sync Frame.io' }]]);
  tables[CONTENT][rec('NEW')][XF.action] = undefined; tables[CONTENT][rec('NEW')][XF.rawFolderUrl] = 'https://f.io/r';
  assert.deepEqual(await one(rec('NEW'), 'syncFrame'), [[CONTENT, rec('NEW'), { [XF.action]: 'Sync Frame.io' }]]);
  assert.deepEqual(await one(rec('SYNCED'), 'routeDavinci'), [[CONTENT, rec('SYNCED'), { [XF.editingRoute]: 'Manual Editor' }]], 'DaVinci = the field\'s "Manual Editor" choice');
  assert.deepEqual(await one(rec('SYNCED'), 'routeOpus'), [[CONTENT, rec('SYNCED'), { [XF.editingRoute]: 'OpusClip' }]]);
  assert.deepEqual(await one(rec('SYNCED'), 'editFull'), [[CONTENT, rec('SYNCED'), { [XF.message]: AIP_MESSAGE }]], 'Edit full video: AI Producer via Sienna, no OpusClip API project (2026-12-07)');
  assert.ok(longFormSubmitted(AIP_MESSAGE) && recordingSynced(AIP_MESSAGE), 'a second press is refused; the recording still counts as synced');
  tables[CONTENT][rec('SYNCED')][XF.message] = 'Recording found';
  assert.deepEqual(await one(rec('FINAL'), 'thumbnailApprove'), [[CONTENT, rec('FINAL'), { [XF.thumbnailStatus]: 'Approved' }]]);
  assert.deepEqual(await one(rec('FINAL'), 'shortClips'), [[CONTENT, rec('FINAL'), { [XF.action]: 'Submit to OpusClip' }]], 'Create short clips');
  assert.deepEqual(await one(rec('CLIPS'), 'refreshClips'), [[CONTENT, rec('CLIPS'), { [XF.action]: 'Refresh Opus Clips' }]], 'Check clip status');
  tables[CONTENT][rec('CLIPS')][XF.action] = undefined;
  assert.deepEqual(await one(rec('CLIPS'), 'posts'), [[CONTENT, rec('CLIPS'), { [CF.transcript]: 'the script', [XF.action]: 'Generate Distribution Pack' }]], 'Generate posts (no transcript: the script is copied in, 2026-12-06)');
  tables[CONTENT][rec('CLIPS')][XF.action] = undefined;
  assert.deepEqual(await one(rec('CLIPS'), 'postsBrief', { channels: ['Reddit', 'Resource', 'Instagram', 'Nope'], count: 4, minScore: 90 }),
    [[CONTENT, rec('CLIPS'), { [AF.requestedClipCount]: 4, [AF.minimumClipScore]: 90, [XF.distributionChannels]: ['Instagram', 'Reddit'], [XF.action]: 'Generate Distribution Pack' }]], 'the repurposing brief (Resource stays off; the typed score wins, 2026-12-04), then the pack');
  // Upload to YouTube (2026-12-07): refused until the thumbnail is approved and the details exist; queues for the Mac; cancel clears it.
  const F = tables[CONTENT][rec('FINAL')];
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUpload', { visibility: 'private' })).status, 409, 'thumbnail not approved, no details');
  Object.assign(F, { [XF.thumbnailStatus]: 'Approved', [CF.ytTitle]: 'The title', [XF.youtubeDescription]: 'The description' });
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUpload', { visibility: 'everyone' })).status, 400, 'unknown visibility');
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUpload', { visibility: 'schedule', when: '2020-01-01T09:00' })).status, 400, 'a past time');
  assert.deepEqual(await one(rec('FINAL'), 'youtubeUpload', { visibility: 'private' }), [[CONTENT, rec('FINAL'), { [XF.youtubeUpload]: 'queued:private' }]]);
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUpload', { visibility: 'public' })).status, 409, 'already queued');
  assert.deepEqual(await one(rec('FINAL'), 'youtubeUploadCancel'), [[CONTENT, rec('FINAL'), { [XF.youtubeUpload]: '' }]]);
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUploadCancel')).status, 409, 'nothing queued');
  const day30 = new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const sched = await one(rec('FINAL'), 'youtubeUpload', { visibility: 'schedule', when: `${day30}T13:00` });
  assert.deepEqual(sched, [[CONTENT, rec('FINAL'), { [XF.youtubeUpload]: `queued:schedule:${nyWallToUtc(day30, '13:00').toISOString()}` }]], 'New York wall time → ISO');
  F[XF.youtubeUpload] = 'uploading';
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUploadCancel')).status, 409, 'cannot stop an upload in progress');
  F[XF.youtubeUpload] = '';
  // Saving the YouTube link also marks the long video Published, with Published At now (2026-12-06 bug check).
  const yw = await one(rec('FINAL'), 'youtubeUrl', { url: 'https://www.youtube.com/watch?v=KYb_fCs1klg' });
  assert.deepEqual([yw.length, yw[0][2][XF.youtubeUrl], yw[0][2][XF.publishingStatus]], [1, 'https://www.youtube.com/watch?v=KYb_fCs1klg', 'Published']);
  assert.ok(Math.abs(Date.parse(String(yw[0][2][XF.youtubePublishedAt])) - Date.now()) < 60_000, 'Published At = now');
  const log = (await db.query(`SELECT action, changes FROM hq_content_log ORDER BY id`)).rows;
  assert.equal(log.length, 14, 'every write is logged');
  assert.deepEqual(log[0].changes, [{ field: 'Content Automation Action', from: '', to: 'Sync Frame.io' }]);
});

test('content r5 API: webhook buttons call the Content Center\'s n8n webhook with its exact body', { skip }, async () => {
  fixtures();
  const alex = await login('alex@dulcy.io');
  const hook = async (id: string, action: string, extra: Record<string, unknown> = {}) => {
    fetches = []; writes = []; const r = await runIt(alex, id, action, extra); assert.equal(r.status, 200, `${action}: ${r.text}`);
    assert.deepEqual(writes, [], `${action} writes nothing itself`); return fetches;
  };
  // Generate script (Alex 2026-12-04: on demand, instant): no n8n, no field write; Sienna's job for THIS video is queued now.
  await db.query(`DELETE FROM jobs WHERE kind='sienna.prep'`);
  tables[CONTENT][rec('NEW')][CF.script] = undefined;
  assert.deepEqual(await hook(rec('NEW'), 'script'), [], 'no n8n webhook any more');
  assert.deepEqual((await db.query(`SELECT record_id, status FROM jobs WHERE kind='sienna.prep'`)).rows, [{ record_id: rec('NEW'), status: 'queued' }]);
  // Skip script / Write a script anyway: the Script Skipped box, logged; refused when there is nothing to skip or undo.
  writes = [];
  assert.equal((await runIt(alex, rec('NEW'), 'unskipScript')).status, 409, 'not skipped yet');
  assert.equal((await runIt(alex, rec('NEW'), 'skipScript')).status, 200);
  assert.deepEqual(writes, [[CONTENT, rec('NEW'), { [CF.scriptSkipped]: true }]]);
  assert.equal((await runIt(alex, rec('NEW'), 'skipScript')).status, 409, 'already skipped');
  writes = [];
  assert.equal((await runIt(alex, rec('NEW'), 'unskipScript')).status, 200);
  assert.deepEqual(writes, [[CONTENT, rec('NEW'), { [CF.scriptSkipped]: false }]]);
  tables[CONTENT][rec('NEW')][CF.script] = 'Already written';
  await db.query(`UPDATE jobs SET status='succeeded' WHERE kind='sienna.prep'`);
  assert.equal((await runIt(alex, rec('NEW'), 'script')).status, 200, 'a script exists: Regenerate script');
  assert.deepEqual((await db.query(`SELECT input FROM jobs WHERE kind='sienna.prep' ORDER BY id DESC LIMIT 1`)).rows[0].input, { regenerate: true }, 'a fresh script over the old one');
  assert.equal((await runIt(alex, rec('NEW'), 'skipScript')).status, 409, 'a script exists: nothing to skip');
  // Script note (Alex 2026-12-07: "why couldn't I just tell Sienna"): saved at the end of the Description, then the writer starts.
  await db.query(`DELETE FROM jobs WHERE kind='sienna.prep'`);
  tables[CONTENT][rec('NEW')][CF.description] = 'Old angle.';
  writes = [];
  const noted = await runIt(alex, rec('NEW'), 'script', { note: '  Rewrite 3-5 bad cold emails live  ' });
  assert.equal(noted.status, 200, noted.text);
  assert.match(noted.text, /Note saved/);
  assert.equal(writes.length, 1);
  assert.match(String(tables[CONTENT][rec('NEW')][CF.description]), /^Old angle\.\n\n\*\*Alex's notes for the script \(\d{4}-\d{2}-\d{2}\):\*\* Rewrite 3-5 bad cold emails live$/, 'kept the old text, note last');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='sienna.prep' AND status='queued'`)).rows[0].n, 1, 'the writer started at once');
  assert.ok((await db.query(`SELECT 1 FROM hq_content_log WHERE action='script_note' AND record_id=$1`, [rec('NEW')])).rowCount, 'logged');
  // Empty note: exactly the old button (no write, writer starts).
  await db.query(`DELETE FROM jobs WHERE kind='sienna.prep'`);
  writes = [];
  assert.equal((await runIt(alex, rec('NEW'), 'script', { note: '   ' })).status, 200);
  assert.deepEqual(writes, [], 'empty note: nothing saved');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='sienna.prep' AND status='queued'`)).rows[0].n, 1);
  // Too long: refused with a clear message, nothing saved, nothing started.
  await db.query(`DELETE FROM jobs WHERE kind='sienna.prep'`);
  writes = [];
  const long = await runIt(alex, rec('NEW'), 'script', { note: 'x'.repeat(4001) });
  assert.equal(long.status, 400);
  assert.match(long.text, /4001 characters; keep it under 4,000/);
  assert.deepEqual(writes, []);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='sienna.prep' AND status='queued'`)).rows[0].n, 0);
  // Chat tool script_note (Ada / Sienna, Alex's own chat): the same path, found by title.
  const { runScriptNote } = await import('../src/hq/chatPlan.js');
  const started: string[] = [];
  const cx = (agent: string, asked = false) => ({ db, cfg: {} as Config, at: at as any, owner: true, asked, agent, by: 'Alex', startScript: async (v: string) => { started.push(v); return 'job 1'; } });
  await assert.rejects(runScriptNote(cx('Atlas'), { video: 'no folder', note: 'x' }), /Ada and Sienna/);
  await assert.rejects(runScriptNote(cx('Sienna', true), { video: 'no folder', note: 'x' }), /own chat only/);
  _resetContentCache();
  const many = await runScriptNote(cx('Sienna'), { video: 'o', note: 'x' }) as any;
  assert.equal(many.data.started, false, 'two or more titles match: ask, save nothing');
  tables[CONTENT][rec('NEW')][CF.description] = 'Angle.';
  const ok = await runScriptNote(cx('Sienna'), { video: 'NO FOLDER', note: 'Use real spam emails' }) as any;
  assert.equal(ok.data.saved, true);
  assert.deepEqual(started, [rec('NEW')], 'the writer started for that video');
  assert.match(String(tables[CONTENT][rec('NEW')][CF.description]), /^Angle\.\n\n\*\*Alex's notes for the script \(.+\):\*\* Use real spam emails$/);
  tables[CONTENT][rec('NEW')][CF.description] = undefined;
  tables[CONTENT][rec('NEW')][CF.script] = 'the script';
  tables[CONTENT][rec('FINAL')][XF.finalThumbnailUrl] = undefined;
  assert.deepEqual(await hook(rec('FINAL'), 'thumbnail'), [{ url: HOOK('THUMBNAIL'), body: { recordId: rec('FINAL'), action: 'Generate Thumbnail' } }]);
  tables[CONTENT][rec('FINAL')][XF.finalThumbnailUrl] = 'https://f.io/t';
  answer = (_u, b) => ({ status: 202, body: { accepted: true, requestId: b.requestId } });
  const rv = await hook(rec('FINAL'), 'thumbnailRevise', { changes: '  Bigger text  ' });
  assert.deepEqual([rv[0].url, { ...rv[0].body, requestId: 'x' }], [HOOK('THUMBNAIL_REVISE'), { recordId: rec('FINAL'), action: 'Revise Thumbnail', changes: 'Bigger text', requestId: 'x', expectedThumbnailUrl: 'https://f.io/t' }]);
  assert.match(rv[0].body.requestId, /^[0-9a-f-]{36}$/);
  answer = () => ({ status: 202, body: { accepted: true, requestId: 'someone-else' } });
  assert.equal((await runIt(alex, rec('FINAL'), 'thumbnailRevise', { changes: 'x' })).status, 502, 'Revise must echo our request id (202 + accepted), like the Content Center checks');
  answer = () => ({ status: 202, body: { accepted: true } });
  assert.deepEqual(await hook(rec('FINAL'), 'youtubeDetails'), [{ url: HOOK('YOUTUBE'), body: { recordId: rec('FINAL'), action: 'Prepare YouTube Details' } }]);
  tables[CONTENT][rec('CLIPS')][XF.action] = 'Generate Distribution Pack';
  assert.deepEqual(await hook(rec('CLIPS'), 'postsRetry'), [{ url: HOOK('DISTRIBUTION'), body: { recordId: rec('CLIPS'), action: 'Generate Distribution Pack' } }]);
  // Prepare YouTube details: n8n answers with an error → the Content Center's own channel template (its fallback).
  answer = () => ({ status: 500 });
  writes = [];
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeDetails')).status, 200);
  assert.deepEqual(writes, [[CONTENT, rec('FINAL'), { [CF.ytTitle]: 'Final in Frame.io', [XF.youtubeDescription]: buildYouTubeDescription(RAW, 'Final in Frame.io', 'One. Two. Three. Four.', '') }]]);
});

test('content r5 API: the Content Center\'s guards — one automation at a time, approved ideas only, short-clips identity, no webhook not set up', { skip }, async () => {
  fixtures();
  const alex = await login('alex@dulcy.io');
  for (const a of ['syncFrame', 'thumbnail', 'youtubeDetails', 'posts']) assert.equal((await runIt(alex, rec('BUSY'), a)).status, 409, `${a} while "Sync Frame.io" runs`);
  assert.equal((await runIt(alex, rec('IDEA'), 'syncFrame')).status, 409, 'an idea waiting for approval');
  assert.equal((await runIt(alex, rec('NEW'), 'editFull')).status, 409, 'no OpusClip route / no recording yet');
  assert.equal((await runIt(alex, rec('CLIPS'), 'shortClips')).status, 409, 'already submitted: no duplicate project');
  tables[CONTENT][rec('CLIPS')][XF.shortSourceAssetId] = 'OTHER';
  assert.equal((await runIt(alex, rec('CLIPS'), 'refreshClips')).status, 409, 'the job belongs to another final video');
  assert.equal((await runIt(alex, rec('CLIPS'), 'thumbnailApprove')).status, 409, 'on YouTube: the thumbnail is final');
  assert.equal((await runIt(alex, rec('CLIPS'), 'postsRetry')).status, 409, 'retry only for a stuck pack');
  assert.equal((await runIt(alex, rec('FINAL'), 'youtubeUrl', { url: 'https://vimeo.com/1' })).status, 400);
  assert.equal((await runIt(alex, rec('FINAL'), 'thumbnailRevise', { changes: '' })).status, 400);
  assert.equal((await runIt(alex, rec('NEW'), 'thumbnail')).status, 409, 'no finished video yet: no thumbnail (2026-12-06)');
  tables[CONTENT][rec('SYNCED')][XF.message] = 'Long-form editing pass submitted to OpusClip.';
  assert.equal((await runIt(alex, rec('SYNCED'), 'editFull')).status, 409, 'n8n\'s "editing pass submitted" counts as sent: no second paid project');
  assert.deepEqual([writes, fetches], [[], []], 'a refusal writes and sends nothing');
  // "Ask Sienna to edit it now" (2026-12-07): puts the full edit on Sienna's list; writes nothing on the video.
  writes = [];
  const ask = await runIt(alex, rec('SYNCED'), 'askEditor');
  assert.equal(ask.status, 200, ask.text);
  assert.deepEqual(writes, []);
  const task = (await db.query(`SELECT agent, title, status FROM hq_agent_tasks WHERE title LIKE 'Finish the full-video edit:%'`)).rows;
  assert.equal(task.length, 1);
  assert.deepEqual([task[0].agent, task[0].status], ['Sienna', 'open']);
  assert.equal((await runIt(alex, rec('NEW'), 'askEditor')).status, 409, 'not sent to OpusClip yet');
  // Progress bar + the rest by itself (Alex 2026-12-07): Sienna's edit task is edit:<rec>, with a 45-minute first estimate;
  // when she marks it done (task link) the thumbnail and the YouTube details start by themselves.
  const ed = await editorView(db, rec('SYNCED'));
  assert.ok(ed && ed.key === `edit:${rec('SYNCED')}` && ed.agent === 'Sienna' && ed.link === `content/items/${rec('SYNCED')}`);
  await db.query(`INSERT INTO hq_agent_tasks (agent, source_key, title, status) VALUES ('Sienna', $1, 'Finish the full-video edit: F', 'in_progress')`, [`edit:${rec('FINAL')}`]);
  const tid = Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [`edit:${rec('FINAL')}`])).rows[0].id);
  fetches = [];
  assert.equal((await applyTaskLink(db, tid, 'Sienna', { status: 'done' })).status, 200);
  assert.ok(fetches.some((f) => f.url === HOOK('THUMBNAIL') && f.body.recordId === rec('FINAL')), `thumbnail started: ${JSON.stringify(fetches.map((f) => f.url))}`);
  assert.ok(fetches.some((f) => f.url === HOOK('YOUTUBE') && f.body.recordId === rec('FINAL')), 'YouTube details started');
  fetches = [];
  assert.equal((await applyTaskLink(db, tid, 'Sienna', { status: 'done' })).status, 200);
  assert.deepEqual(fetches, [], 'only once');
  // A server without the webhook set up (and no n8n key): 503, nothing sent.
  const bare = createServer(db, { ...cfg(), contentHooks: {} }, { at: at as any, webDir, fetchImpl: fakeFetch });
  await new Promise<void>((r) => bare.listen(0, '127.0.0.1', () => r()));
  const keep = port; port = (bare.address() as AddressInfo).port;
  try {
    const a2 = await login('alex@dulcy.io');
    const r = await runIt(a2, rec('FINAL'), 'thumbnail');
    assert.equal(r.status, 503, r.text); assert.match(r.body.error, /CONTENT_HOOK_THUMBNAIL/);
    // "Prepare YouTube details" with no webhook: nothing can be sent, so the channel template is written (it used to stop with 503).
    writes = [];
    const y = await runIt(a2, rec('FINAL'), 'youtubeDetails');
    assert.equal(y.status, 200, y.text); assert.match(y.body.message, /channel template/);
    assert.deepEqual(writes.map((w) => Object.keys(w[2]).sort()), [[CF.ytTitle, XF.youtubeDescription].sort()]);
  } finally { bare.close(); port = keep; }
  assert.deepEqual(fetches, []);
});

test('content r5 API: Distribution per platform; Approve never schedules; Schedule is its own press (Instagram / YouTube only)', { skip }, async () => {
  fixtures();
  const alex = await login('alex@dulcy.io');
  const d = await call(`/hq/api/content/items/${rec('CLIPS')}`, { cookie: alex });
  assert.equal(d.status, 200, d.text);
  assert.deepEqual(d.body.distribution.platforms.map((p: any) => [p.platform, p.drafts.map((x: any) => x.id), p.chosen]),
    [['Instagram', [drec('IG')], true], ['TikTok', [], false], ['Reddit', [drec('RD')], true], ['Newsletter', [drec('NL')], false]], 'one row per platform; TikTok is posted by hand; another video\'s draft is not here');
  assert.equal(d.body.distribution.platforms[0].drafts[0].body, 'Caption text');
  assert.equal(d.body.distribution.platforms[0].drafts[0].canSchedule, true);
  assert.deepEqual(fetches, []);
  // Approve: Approval Status only. No webhook, no Scheduled At (the hourly n8n scheduler skips rows without one).
  let r = await call(`/hq/api/content/drafts/${drec('IG')}`, { cookie: alex, body: { verdict: 'approve' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([writes, fetches], [[[DISTRIBUTION, drec('IG'), { [DF.approval]: 'Approved' }]], []]);
  writes = [];
  r = await call(`/hq/api/content/drafts/${drec('RD')}`, { cookie: alex, body: { verdict: 'changes' } });
  assert.deepEqual(writes, [[DISTRIBUTION, drec('RD'), { [DF.approval]: 'Rejected' }]], 'Needs changes = the base\'s "Rejected" choice');
  // Schedule: refused for Reddit, for a time in the past, before approval; then the Content Center's scheduling webhook.
  writes = [];
  const soon = new Date(Date.now() + 2 * 86_400_000).toISOString();
  assert.equal((await call(`/hq/api/content/drafts/${drec('RD')}/schedule`, { cookie: alex, body: { at: soon } })).status, 409, 'Reddit is posted by hand');
  assert.equal((await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: '2099-01-01T15:00:00Z' } })).status, 400, 'too far ahead');
  assert.equal((await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: '2020-01-01T15:00:00Z' } })).status, 400);
  tables[DISTRIBUTION][drec('IG')][DF.approval] = 'Needs Review';
  assert.equal((await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: soon } })).status, 409, 'approve first');
  assert.deepEqual([writes, fetches], [[], []]);
  tables[DISTRIBUTION][drec('IG')][DF.approval] = 'Approved';
  r = await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: soon } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(writes, [[DISTRIBUTION, drec('IG'), { [DF.scheduledAt]: soon }]]);
  assert.deepEqual(fetches, [{ url: HOOK('SCHEDULE'), body: { distributionRecordId: drec('IG') } }], 'the same body the Content Center\'s approve sends');
  // 2026-12-04: the box's value has no zone and is New York time (not the device's); an empty Publishing Status is a draft too.
  writes = []; fetches = [];
  tables[DISTRIBUTION][drec('IG')][DF.publishing] = undefined;
  const wallDay = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  r = await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: `${wallDay}T13:00` } });
  assert.equal(r.status, 200, r.text);
  const iso = String(writes[0][2][DF.scheduledAt]);
  assert.equal(new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    `${wallDay.slice(5, 7)}/${wallDay.slice(8, 10)}/${wallDay.slice(0, 4)}, 13:00`, '1 PM in New York');
  tables[DISTRIBUTION][drec('IG')][DF.publishing] = 'Scheduled';
  assert.equal((await call(`/hq/api/content/drafts/${drec('IG')}/schedule`, { cookie: alex, body: { at: soon } })).status, 409, 'already scheduled');
  // Newsletter approve: the Content Center's preview webhook (nothing is sent to subscribers).
  writes = []; fetches = [];
  answer = () => ({ status: 200, body: { ok: true, subscriberCount: 12 } });
  r = await call(`/hq/api/content/drafts/${drec('NL')}`, { cookie: alex, body: { verdict: 'approve' } });
  assert.equal(r.status, 200, r.text); assert.match(r.body.message, /12 subscribed emails.*Nothing was sent/);
  assert.deepEqual([writes, fetches], [[[DISTRIBUTION, drec('NL'), { [DF.approval]: 'Approved' }]], [{ url: HOOK('NEWSLETTER'), body: { recordId: drec('NL') } }]]);
});

test('post everywhere: Typefully text split and call (key only in the header); not connected = nothing sent', async () => {
  assert.deepEqual(typefullyPosts('x', 'short'), [{ text: 'short' }]);
  const long = `${'a '.repeat(150)}\n\n${'b '.repeat(20)}`;
  const parts = typefullyPosts('x', long);
  assert.ok(parts.length >= 2 && parts.every((p) => p.text.length <= 280), 'X: every post fits 280');
  assert.deepEqual(typefullyPosts('linkedin', long), [{ text: long.trim() }], 'LinkedIn: one post');
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (u: string, init: RequestInit) => { seen.push({ url: String(u), init }); return new Response(JSON.stringify({ id: 77 }), { status: 201 }); }) as unknown as typeof fetch;
  const base = { contentHooks: {}, contentWebhookBase: 'https://n8n.example', n8nApiKey: '', n8nBaseUrl: 'http://n8n.local' };
  assert.equal((await typefullyPublish(base, 'x', 'hi', 'T', f)).ok, false);
  assert.equal(seen.length, 0, 'no key: nothing sent');
  const r = await typefullyPublish({ ...base, typefullyApiKey: 'tk_secret', typefullySocialSetId: '185300' }, 'linkedin', 'Hello', 'T', f);
  assert.deepEqual(r, { ok: true, id: '77', error: '' });
  assert.equal(seen[0].url, 'https://api.typefully.com/v2/social-sets/185300/drafts');
  assert.equal((seen[0].init.headers as Record<string, string>).authorization, 'Bearer tk_secret');
  const body = JSON.parse(String(seen[0].init.body));
  assert.deepEqual([body.publish_at, body.platforms.linkedin.posts], ['now', [{ text: 'Hello' }]]);
  assert.ok(!String(seen[0].init.body).includes('tk_secret'), 'the key is never in the body');
});

test('content API: "Approve & post everywhere" approves every open draft and sends each where it goes; owner only; never twice', { skip }, async () => {
  fixtures();
  tables[DISTRIBUTION][drec('LI')] = { [DF.parent]: [rec('CLIPS')], [DF.platform]: 'LinkedIn', [DF.outputType]: 'Post', [DF.title]: 'LI post', [DF.body]: 'Hello LinkedIn', [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft' };
  (tables[CONTENT][rec('CLIPS')][XF.distributionRecords] as string[]).push(drec('LI'));
  const josh = await login('josh@dulcy.io');
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/post-all`, { cookie: josh, body: {} })).status, 403);
  const alex = await login('alex@dulcy.io');
  const r = await call(`/hq/api/content/items/${rec('CLIPS')}/post-all`, { cookie: alex, body: {} });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.body.results.map((x: any) => [x.platform, x]));
  assert.equal(by.Instagram.ok, true, 'Instagram → OpusClip');
  assert.match(by.Reddit.outcome, /GPT posts it/);
  assert.match(by.Newsletter.outcome, /not sent/);
  assert.match(by.LinkedIn.outcome, /Mac posts it/);
  assert.equal(fetches.filter((x) => x.url === HOOK('SCHEDULE')).length, 1, 'one OpusClip call after all times are saved');
  assert.ok(!fetches.some((x) => /typefully/.test(x.url)), 'Typefully not set up on this server: nothing sent');
  // Its slot: a Mon/Wed/Fri (3 clips a week), 10 AM-4 PM New York, not in the past (2026-12-06: no longer all 10 minutes out).
  const slotOk = (iso: unknown) => {
    const t = Date.parse(String(iso));
    const ny = new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
    return t > Date.now() && /^(Mon|Wed|Fri)/.test(ny) && Number(ny.split(' ').pop()) >= 10 && Number(ny.split(' ').pop()) < 16;
  };
  assert.ok(slotOk(tables[DISTRIBUTION][drec('IG')][DF.scheduledAt]), String(tables[DISTRIBUTION][drec('IG')][DF.scheduledAt]));
  // X / LinkedIn with no Typefully: queued for the Mac poster (Scheduled + External Post ID "mac:queued") on a Mon/Wed/Fri.
  const li = tables[DISTRIBUTION][drec('LI')];
  assert.deepEqual([li[DF.publishing], li[DF.externalId], li[DF.approval]], ['Scheduled', 'mac:queued', 'Approved']);
  assert.ok(slotOk(li[DF.scheduledAt]));
  for (const id of [drec('IG'), drec('RD'), drec('NL')]) assert.equal(tables[DISTRIBUTION][id][DF.approval], 'Approved');
  assert.equal(tables[DISTRIBUTION][drec('ELSE')][DF.approval], 'Needs Review', "another video's draft is untouched");
  // A second press never re-sends a post that is already going out.
  tables[DISTRIBUTION][drec('IG')][DF.publishing] = 'Scheduled';
  fetches = [];
  const again = await call(`/hq/api/content/items/${rec('CLIPS')}/post-all`, { cookie: alex, body: {} });
  assert.ok(!fetches.some((x) => x.url === HOOK('SCHEDULE')), 'Instagram not scheduled twice');
  assert.equal(again.status, 200);
});

test('content r5 API: "complete distribution stats" — where, when, views, likes, comments per platform', { skip }, async () => {
  fixtures();
  const alex = await login('alex@dulcy.io');
  // A draft marked "Needs changes" is not recorded as posted (it would flip to Approved + Published; 2026-12-04).
  tables[DISTRIBUTION][drec('RD')][DF.approval] = 'Rejected';
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: drec('RD'), url: 'https://www.reddit.com/r/coldemail/comments/abc' } })).status, 409);
  assert.deepEqual(writes, []);
  tables[DISTRIBUTION][drec('RD')][DF.approval] = 'Needs Review';
  let r = await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: drec('RD'), url: 'https://www.reddit.com/r/coldemail/comments/abc', postedOn: '2026-11-27', views: 1200, likes: 40, comments: 9 } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(writes, [[DISTRIBUTION, drec('RD'), { [DF.approval]: 'Approved', [DF.publishing]: 'Published', [DF.postUrl]: 'https://www.reddit.com/r/coldemail/comments/abc' }]], 'the Content Center\'s "mark as published" write');
  writes = [];
  r = await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: drec('RD'), url: 'https://www.reddit.com/r/coldemail/comments/abc', postedOn: '2026-11-27', views: 1500, likes: 41, comments: 9 } });
  assert.deepEqual(writes, [], 'same link: only the stats change');
  r = await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: 'TikTok', url: 'https://www.tiktok.com/@alexwoung/video/1', postedOn: '2026-11-28', views: 300 } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(writes, [], 'TikTok has no draft in Airtable: HQ only');
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: drec('RD'), url: 'https://x.com/a/status/1' } })).status, 400, 'a Reddit post needs a Reddit link');
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: drec('ELSE'), url: 'https://x.com/a/status/1' } })).status, 400, 'another video\'s draft');
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: 'TikTok', views: -3 } })).status, 400);
  assert.equal((await call(`/hq/api/content/items/${rec('CLIPS')}/posted`, { cookie: alex, body: { slot: 'TikTok', postedOn: '11/28' } })).status, 400);
  const d = await call(`/hq/api/content/items/${rec('CLIPS')}`, { cookie: alex });
  const rd = d.body.distribution.platforms.find((p: any) => p.platform === 'Reddit').drafts[0];
  assert.deepEqual([rd.publishing, rd.stats.views, rd.stats.postedOn], ['Published', 1500, '2026-11-27']);
  assert.deepEqual(d.body.distribution.platforms.find((p: any) => p.platform === 'TikTok').manual.views, 300);
  assert.deepEqual(d.body.distribution.totals, { posts: 2, views: 1800, likes: 41, comments: 9 });
  assert.equal(d.body.distribution.posted, 2);
  assert.deepEqual(fetches, [], 'recording a post never posts or calls n8n');
});

test('posting days: Mon/Wed/Fri (3 a week), random time 10 AM-4 PM New York, skips used days, today only with room (2026-12-06)', () => {
  // 2026-12-07 is a Monday. Noon New York on Monday 12/7 = 17:00Z.
  const noon = Date.parse('2026-12-07T17:00:00Z');
  const mid = () => 0.5;
  const a = postSlots('2026-12-07', 3, new Set(), 3, noon, mid);
  assert.deepEqual(a.map((x) => x.ymd), ['2026-12-07', '2026-12-09', '2026-12-11']);
  assert.equal(a[0].iso, '2026-12-07T19:07:00.000Z', 'today: between 12:15 and 4 PM (random 0.5 → 2:07 PM)');
  assert.equal(a[1].iso, '2026-12-09T18:00:00.000Z', 'another day: 10 AM-4 PM (0.5 → 1 PM)');
  assert.deepEqual(postSlots('2026-12-07', 2, new Set(['2026-12-07', '2026-12-09']), 3, noon, mid).map((x) => x.ymd), ['2026-12-11', '2026-12-14'], 'used days skipped');
  const late = Date.parse('2026-12-07T21:00:00Z'); // 4 PM New York: no room today
  assert.deepEqual(postSlots('2026-12-07', 1, new Set(), 3, late, mid).map((x) => x.ymd), ['2026-12-09']);
  assert.deepEqual(postSlots('2026-12-07', 2, new Set(), 2, noon, mid).map((x) => x.ymd), ['2026-12-08', '2026-12-10'], '2 a week: Tue/Thu');
  for (const r of [0, 0.999]) for (const x of postSlots('2026-12-08', 5, new Set(), 3, noon, () => r)) {
    const h = Number(new Date(x.iso).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }));
    assert.ok(h >= 10 && h < 16, x.iso);
  }
  assert.deepEqual(postSlots('soon', 1, new Set()), []);
  assert.ok(longFormSubmitted('Long-form editing pass submitted to OpusClip.'), 'the n8n message that comes before the project id');
});

test('script note (Alex 2026-12-07): appended last with the NY date; the writer\'s prompt puts it first', async () => {
  const { withScriptNote } = await import('../src/hq/contentActions.js');
  const { scriptNotePriority } = await import('../src/agents/sienna.js');
  const now = Date.parse('2026-12-08T03:00:00Z'); // 10 PM Dec 7 in New York
  const one = withScriptNote('Angle.  \n', 'Use real spam emails', now);
  assert.equal(one, "Angle.\n\n**Alex's notes for the script (2026-12-07):** Use real spam emails");
  assert.equal(withScriptNote('', 'x', now), "**Alex's notes for the script (2026-12-07):** x", 'empty description: just the note');
  assert.match(withScriptNote(one, 'Second', now), /real spam emails\n\n\*\*Alex's notes for the script \(2026-12-07\):\*\* Second$/, 'newest last');
  assert.match(scriptNotePriority(one), /^TOP PRIORITY: .*notes win/);
  assert.equal(scriptNotePriority('Angle only.'), '', 'no note: the prompt is unchanged');
});
