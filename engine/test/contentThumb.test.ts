// The Content Center in the engine, step 2: thumbnail, thumbnail changes, YouTube details (contentThumb.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { JobContext } from '../src/context.js';
import type { Job } from '../src/queue.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { XF } from '../src/hq/content.js';
import { runContentAction } from '../src/hq/contentActions.js';
import { _setFrameioFetch } from '../src/providers/frameio.js';
import { sealSecret } from '../src/instant/secrets.js';
import { PORTRAIT_FOLDER, REQUIRED_STYLE, STYLE_FOLDER, TF, contentThumbnailStage, contentYoutubeDetailsStage, lookIndex, newestImage, pickLook, shortText, thumbText, slug, styleRefs, thumbnailPng, youtubeDescription, youtubeJson, youtubePrompt, youtubeSource } from '../src/hq/contentThumb.js';
import { checkChapters } from '../src/hq/contentEditor.js';
import { checkTaskUpdate } from '../src/hq/taskLink.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recTHUMB000000001';
const P = '4dc8ec5f-18e7-4e31-be46-96851ff020c7';
const FINAL = 'ffffffff-0000-0000-0000-00000000000f';
const img = (id: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({ id, name: `${id}.jpg`, type: 'file', status: '', mediaType: 'image/jpeg', viewUrl: '', downloadUrl: `https://assets.frame.io/${id}`, updatedAt, ...extra });
/** A minimal PNG header of w x h (enough for the checks). */
function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

// ---------- pure ----------
test('thumbnail rotation (Alex 2026-12-08): neighbours differ on background, face and layout; no repeat for 140 (Raw 7 formats, 2026-12-10)', () => {
  const seen = new Set<string>();
  for (let n = 0; n < 140; n++) {
    const a = pickLook(n), b = pickLook(n + 1);
    assert.notEqual(a.background, b.background); assert.notEqual(a.face, b.face); assert.notEqual(a.layout, b.layout);
    seen.add(JSON.stringify(a));
  }
  assert.equal(seen.size, 140);
  assert.equal(new Set(Array.from({ length: 7 }, (_, n) => pickLook(n).layout)).size, 7, '7 different formats');
  assert.deepEqual(pickLook(-3), pickLook(0));
  const vids = [{ id: 'recC', createdTime: '2026-12-06T23:28:07Z' }, { id: 'recA', createdTime: '2026-11-01T00:00:00Z' }, { id: 'recB', createdTime: '2026-12-06T23:28:07Z' }];
  assert.deepEqual(['recA', 'recB', 'recC'].map((x) => lookIndex(vids, x)), [0, 1, 2], 'same-minute videos still get different looks');
  assert.equal(lookIndex(vids, 'recNew'), 3);
});
test('thumbnail text: Sienna\'s "Text:" from Notes, else the image model picks a whole phrase', () => {
  const notes = '**Title options**\n- x\n\n**Thumbnail:** Alex holding a phone, shocked. Text: "Run the Test"\n\n**Gamma outline**\n- y';
  assert.equal(thumbText('Whatever Title Here Now Yes', notes), 'RUN THE TEST');
  assert.equal(thumbText('Bigger Agencies Are Not Safer At All', ''), '', 'no Sienna text: the image model picks a whole phrase');
  assert.equal(thumbText('Short', '**Thumbnail:** an idea with no text line'), '');
});

test('thumbnail: the text, the file name and the reference picks match n8n', () => {
  assert.equal(shortText('The AI System That Runs My Agency (Full Walkthrough)'), 'THE AI SYSTEM THAT RUNS');
  assert.equal(slug('The AI System: Runs!'), 'the-ai-system-runs');
  assert.equal(newestImage([img('a', '2026-01-01'), img('b', '2026-02-01'), img('c', '2026-03-01', { mediaType: 'video/mp4' })])?.id, 'b');
  const refs = styleRefs([img('x1', '2026-01-01'), img(REQUIRED_STYLE, '2025-01-01'), img('x2', '2026-03-01'), img('face', '2026-04-01'), ...['a', 'b', 'c', 'd', 'e'].map((k, i) => img(k, `2026-02-0${i + 1}`))], 'face');
  assert.equal(refs[0].id, REQUIRED_STYLE, 'PORTFOLIO.jpg always first');
  assert.equal(refs.length, 6);
  assert.ok(!refs.some((r) => r.id === 'face'), 'never the portrait');
  assert.throws(() => styleRefs([img('x1', '2026-01-01')], ''), /PORTFOLIO\.jpg is missing/);
  assert.throws(() => styleRefs([img(REQUIRED_STYLE, '2026-01-01', { downloadUrl: 'https://evil.example/x' })], ''), /unsupported download origin/);
});

test('thumbnail: only a 1536x864 PNG is accepted', () => {
  const ok = { output: [{ type: 'web_search_call' }, { type: 'image_generation_call', result: png(1536, 864).toString('base64') }] };
  assert.equal(thumbnailPng(ok).length, 33);
  assert.throws(() => thumbnailPng({ output: [{ type: 'image_generation_call', result: png(1024, 1024).toString('base64') }] }), /must be 1536x864.*1024x1024/);
  assert.throws(() => thumbnailPng({ output: [{ type: 'image_generation_call', result: JPEG.toString('base64') }] }), /not a PNG/);
  assert.throws(() => thumbnailPng({ output: [] }), /without returning a thumbnail/);
});

test('youtube details: the channel templates, chapters kept, strict JSON', () => {
  const main = youtubeDescription('Alex Woung', 'Watch this next:', 'What you learn.', '0:00 Intro');
  assert.ok(main.startsWith('Watch this next: https://www.youtube.com/watch?v=PhPoRP3eyMc'));
  assert.match(main, /https:\/\/dulcy\.io/);
  assert.match(main, /What you learn\.\n\n———\n\nChapters:\n0:00 Intro/);
  assert.ok(!main.includes('***'), 'no *** (Airtable rich text stores it as \\*\\*\\*, 2026-12-09)');
  const raw = youtubeDescription('Alex Woung Raw', 'ignored', 'Summary.');
  assert.ok(raw.startsWith('Summary.'));
  assert.ok(!raw.includes('dulcy.io') && !raw.includes('Chapters'));
  assert.deepEqual(youtubeJson({ output_text: '{"title":"T","bridgeSentence":"B","summary":"S"}' }), { title: 'T', bridgeSentence: 'B', summary: 'S' });
  assert.deepEqual(youtubeJson({ output: [{ content: [{ type: 'output_text', text: '{"title":"T2","bridgeSentence":"","summary":"S2"}' }] }] }).title, 'T2');
  assert.throws(() => youtubeJson({ output_text: 'not json' }), /valid YouTube details/);
});

// ---------- HQ buttons: engine path ----------
test('youtube details (Alex 2026-12-09): written from the transcript first, first person, nothing invented', () => {
  assert.deepEqual(youtubeSource({ transcript: '[00:00] Hi', script: 'S', description: 'D' }), { text: '[00:00] Hi', kind: 'transcript' });
  assert.equal(youtubeSource({ transcript: ' ', script: 'S', description: 'D' }).kind, 'script');
  assert.equal(youtubeSource({ description: 'Angle: x' }).kind, 'idea');
  assert.equal(youtubeSource({}).kind, 'none');
  const p = youtubePrompt('Alex Woung Raw', 'How I pay myself', '[00:00] I split it 40%', 'transcript');
  assert.match(p, /transcript of the finished video/);
  assert.match(p, /\[00:00\] I split it 40%/);
  assert.match(p, /Never invent numbers, steps, schedules/);
  assert.match(p, /first person/);
  assert.match(p, /Do not repeat result claims/);
  assert.match(p, /under 70 characters/);
  assert.match(youtubePrompt('Alex Woung', 'T', 'Angle: x', 'idea'), /only the idea notes/);
});

test('chapters: YouTube rules (00:00 first, 3+, 10 seconds apart) and the save_transcript link body', () => {
  assert.equal(checkChapters('00:00 Intro\n00:28 Part one\n1:02:05 Late part'), '00:00 Intro\n00:28 Part one\n1:02:05 Late part');
  assert.deepEqual(checkChapters('00:00 A\n00:30 B'), { error: 'chapters: at least 3 lines' });
  assert.match((checkChapters('00:05 A\n00:30 B\n01:00 C') as { error: string }).error, /start at 00:00/);
  assert.match((checkChapters('00:00 A\n00:05 B\n01:00 C') as { error: string }).error, /less than 10 seconds/);
  assert.match((checkChapters('00:00 A\nB\n01:00 C') as { error: string }).error, /line 2/);
  const ok = checkTaskUpdate({ action: 'save_transcript', transcript: '[00:00] Hello', chapters: '00:00 A\n00:30 B\n01:00 C' });
  assert.ok(!('error' in ok) && ok.action === 'save_transcript' && ok.chapters === '00:00 A\n00:30 B\n01:00 C');
  assert.ok('error' in checkTaskUpdate({ action: 'save_transcript', chapters: '00:00 A\n00:30 B\n01:00 C' }));
  assert.ok('error' in checkTaskUpdate({ action: 'save_transcript', transcript: 'x', chapters: '00:00 A' }));
  assert.ok('error' in checkTaskUpdate({ status: 'done', transcript: 'x' }));
});

test('content buttons: thumbnail, changes and YouTube details queue engine jobs; the change request is claimed first', async () => {
  const fields: Record<string, unknown> = { [CF.title]: 'T', [CF.ideaDecision]: 'Approved', [CF.script]: 'x', [XF.finalAssetUrl]: 'https://fin', [XF.finalThumbnailUrl]: `https://next.frame.io/project/${P}/view/aaaaaaaa-0000-0000-0000-000000000001`, [XF.thumbnailStatus]: 'Needs Review' };
  const writes: Record<string, unknown>[] = [];
  const at = { async get() { return { id: REC, fields: { ...fields } }; }, async update(_t: string, _i: string, f: Record<string, unknown>) { writes.push(f); }, async list() { return []; } };
  const db = { query: async () => ({ rows: [] }) } as unknown as Db;
  const started: [string, string, any][] = [];
  const engine = { start: async (k: any, id: string, input?: Record<string, unknown>) => { started.push([k, id, input]); return 'queued'; }, active: async () => null };
  const deps = { at, db, cfg: {} as any, by: 'Alex', engine };
  assert.equal((await runContentAction(deps, REC, 'thumbnail')).status, 200);
  assert.equal((await runContentAction(deps, REC, 'thumbnailRevise', { changes: 'Make the text red' })).status, 200);
  assert.equal((await runContentAction(deps, REC, 'youtubeDetails', { chapters: '0:00 Intro' })).status, 200);
  assert.deepEqual(started.map((x) => x[0]), ['content.thumbnail', 'content.thumbnail', 'content.youtube_details']);
  assert.deepEqual(started[0][2], { mode: 'new' });
  assert.equal(started[1][2].mode, 'revise');
  const claim = writes[0];
  assert.equal(claim[XF.thumbnailStatus], 'Generating');
  assert.equal(claim[TF.previousThumb], fields[XF.finalThumbnailUrl]);
  assert.equal(claim[TF.revisionText], 'Make the text red');
  assert.equal(claim[TF.revisionId], started[1][2].requestId, 'the job carries the claimed request id');
  assert.deepEqual(writes[1], { [TF.chapters]: '0:00 Intro' }, 'typed chapters are saved before the job');
  assert.ok(!writes.some((w) => XF.action in w), 'no Content Automation Action write: n8n never starts too');
});

test('after the edit (2026-12-09): the YouTube details start while the thumbnail runs; a press by hand still waits', async () => {
  const fields: Record<string, unknown> = { [CF.title]: 'T', [CF.ideaDecision]: 'Approved', [CF.script]: 'x', [XF.finalAssetUrl]: 'https://fin' };
  const at = { async get() { return { id: REC, fields: { ...fields } }; }, async update() {}, async list() { return []; } };
  const db = { query: async () => ({ rows: [] }) } as unknown as Db;
  const started: string[] = [];
  const engine = { start: async (k: any) => { started.push(k); return 'queued'; }, active: async () => 'content.thumbnail' };
  const deps = { at, db, cfg: {} as any, by: 'Sienna (after the edit)', engine };
  assert.equal((await runContentAction(deps, REC, 'youtubeDetails', { afterEdit: true })).status, 200);
  assert.deepEqual(started, ['content.youtube_details']);
  assert.equal((await runContentAction(deps, REC, 'youtubeDetails')).status, 409, 'a hand press still waits for the thumbnail');
  assert.equal((await runContentAction(deps, REC, 'thumbnail', { afterEdit: true })).status, 409, 'only the details may run beside it');
});

test('config: CONTENT_ENGINE=on also runs the thumbnail and YouTube details live', () => {
  const on = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', CONTENT_ENGINE: 'on' } as NodeJS.ProcessEnv);
  assert.ok(on.liveStages.includes('content.thumbnail') && on.liveStages.includes('content.youtube_details'));
});

// ---------- the jobs end to end, with fakes ----------
let db: Db;
let air: http.Server;
let airUrl = '';
let tables: Record<string, Record<string, Record<string, unknown>>>;
before(async () => {
  if (skip) return;
  db = createPool(url!);
  await migrate(db);
  air = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      const t = u.pathname.split('/').filter(Boolean)[2];
      const body = raw ? JSON.parse(raw) : null;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'PATCH') { for (const r of body.records) Object.assign(tables[t][r.id], r.fields); res.end(JSON.stringify({ records: body.records })); return; }
      const only = (u.searchParams.get('filterByFormula') ?? '').match(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/)?.[1];
      res.end(JSON.stringify({ records: only && tables[t]?.[only] ? [{ id: only, fields: tables[t][only] }] : [] }));
    });
  });
  await new Promise<void>((r) => air.listen(0, '127.0.0.1', () => r()));
  airUrl = `http://127.0.0.1:${(air.address() as AddressInfo).port}`;
});
after(async () => { _setFrameioFetch(undefined); if (skip) return; air.close(); await db.end(); });

function cfg(openAi = true): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', CONTENT_ENGINE: 'on', AIRTABLE_API_KEY: 'k', AIRTABLE_BASE_URL: airUrl,
    FRAMEIO_CLIENT_ID: 'cid', FRAMEIO_CLIENT_SECRET: 'csec', FRAMEIO_IMS_URL: 'https://ims.test', FRAMEIO_API_URL: 'https://frame.test/v4', OPENAI_BASE_URL: 'https://openai.test',
    ...(openAi ? { OPENAI_API_KEY: 'sk-test' } : {}) } as NodeJS.ProcessEnv) };
}
async function ctxFor(kind: string, input: Record<string, unknown> = {}, openAi = true) {
  await db.query(`DELETE FROM jobs WHERE kind=$1 AND record_id=$2`, [kind, REC]);
  const job = (await db.query(`INSERT INTO jobs (kind, record_id, input, dry_run, status, attempts, max_attempts) VALUES ($1,$2,$3,false,'running',1,1) RETURNING *`, [kind, REC, input])).rows[0] as Job;
  return new JobContext(db, cfg(openAi), job);
}
/** Frame.io (token, files, upload) through the provider hook; downloads and OpenAI through global fetch. */
function fakes(opts: { image?: Buffer } = {}) {
  const log: { method: string; url: string; body: any }[] = [];
  const ai: any[] = [];
  const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
  const files: Record<string, any[]> = {
    [PORTRAIT_FOLDER]: [{ id: 'FACE', name: 'me.jpg', type: 'file', media_type: 'image/jpeg', updated_at: '2026-12-01', media_links: { original: { download_url: 'https://assets.frame.io/FACE' } } }],
    [STYLE_FOLDER]: [{ id: REQUIRED_STYLE, name: 'PORTFOLIO.jpg', type: 'file', media_type: 'image/jpeg', updated_at: '2026-01-01', media_links: { original: { download_url: 'https://assets.frame.io/PORT' } } }],
  };
  _setFrameioFetch((async (u: string, init?: RequestInit) => {
    const s = String(u); const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
    log.push({ method, url: s, body });
    if (s.startsWith('https://ims.test/ims/token/v3')) return ok({ access_token: 'at1', expires_in: 3600, refresh_token: 'rt-2' });
    if (s.includes('/accounts?')) return ok({ data: [{ id: 'ACC', name: 'Alexander Woung' }] });
    const fl = s.match(/folders\/([^/]+)\/files\?/);
    if (fl) return ok({ data: files[fl[1]] ?? [], links: {} });
    const one = s.match(/\/files\/([^/?]+)\?include/);
    if (one) return ok({ data: { id: one[1], type: 'file', media_type: 'image/png', media_links: { original: { download_url: `https://assets.frame.io/${one[1]}` } } } });
    if (s.includes('/local_upload')) return ok({ data: { id: 'NEWTHUMB', view_url: `https://next.frame.io/project/${P}/view/bbbbbbbb-0000-0000-0000-000000000002`, upload_urls: [{ url: 'https://s3.test/put', size: body.data.file_size }] } });
    if (s === 'https://s3.test/put') return new Response('', { status: 200 });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, init?: any) => {
    const s = String(u);
    if (s.startsWith('https://assets.frame.io/')) return new Response(JPEG);
    if (s.startsWith('https://openai.test')) {
      const b = JSON.parse(String(init.body)); ai.push(b);
      if (b.text?.format?.type === 'json_schema') return ok({ output_text: JSON.stringify({ title: 'How I Run My Agency With AI (Full Walkthrough)', bridgeSentence: 'This is one part of the system.', summary: 'You learn the system.' }) });
      return ok({ output: [{ type: 'image_generation_call', result: (opts.image ?? png(1536, 864)).toString('base64') }] });
    }
    return realFetch(u, init);
  }) as typeof fetch;
  return { log, ai, restore: () => { globalThis.fetch = realFetch; } };
}
async function connectFrame() {
  await db.query(`INSERT INTO hq_frameio (id, sealed_token, account_id, account_name) VALUES (1,$1,'ACC','Alexander Woung') ON CONFLICT (id) DO UPDATE SET sealed_token=EXCLUDED.sealed_token, account_id='ACC'`, [sealSecret('x'.repeat(40), 'frameio', 'rt-1')]);
}
const video = (extra: Record<string, unknown> = {}) => ({ [CF.title]: 'The AI System That Runs My Agency', [CF.description]: 'How it works.', [CF.channel]: 'Alex Woung',
  [XF.finalFolderUrl]: `https://next.frame.io/project/${P}/${FINAL}`, [XF.finalAssetUrl]: 'https://fin', ...extra });

test('content.thumbnail: the portrait and PORTFOLIO.jpg go to OpenAI, the PNG goes to the Final folder, status Needs Review', { skip }, async () => {
  await connectFrame();
  const f = fakes();
  try {
    tables = { [CONTENT]: { [REC]: video() } };
    const out = await contentThumbnailStage(await ctxFor('content.thumbnail', { mode: 'new' }));
    assert.equal(out.file, 'NEWTHUMB');
    assert.equal(f.ai.length, 1);
    const content = f.ai[0].input[0].content;
    assert.match(content[0].text, /Thumbnail text: choose 2-4 words that sum up the title as a complete phrase/);
    assert.match(content[0].text, /never cover any letter of the text/);
    assert.match(content[0].text, /REQUIRED LOOK .*background: a dark background with one strong accent light/, 'no thumbnails made yet → look #0');
    assert.match(content[0].text, /When the FORMAT uses an object, show one real, physical object/);
    assert.match(content[1].text, /^IDENTITY REFERENCE/);
    assert.match(content[3].text, /^STYLE REFERENCE 1/);
    assert.ok(String(content[2].image_url).startsWith('data:image/jpeg;base64,'));
    assert.deepEqual(f.ai[0].tools.map((t: any) => t.type), ['web_search', 'image_generation']);
    const up = f.log.find((x) => x.url.includes('/local_upload'))!;
    assert.ok(up.url.includes(`/folders/${FINAL}/files/local_upload`));
    assert.equal(up.body.data.name, 'the-ai-system-that-runs-my-agency-thumbnail.png');
    const v = tables[CONTENT][REC];
    assert.equal(v[XF.thumbnailStatus], 'Needs Review');
    assert.match(String(v[XF.finalThumbnailUrl]), /view\/bbbbbbbb/);
    assert.equal(v[XF.message], 'Thumbnail created and uploaded to Frame.io. Review it before approval.');
  } finally { f.restore(); }
});

test('content.thumbnail: a wrong-size image is never uploaded and the video shows Failed (n8n left it Generating)', { skip }, async () => {
  await connectFrame();
  const f = fakes({ image: png(1024, 1024) });
  try {
    tables = { [CONTENT]: { [REC]: video() } };
    await assert.rejects(contentThumbnailStage(await ctxFor('content.thumbnail', { mode: 'new' })), /1536x864/);
    assert.ok(!f.log.some((x) => x.url.includes('/local_upload')), 'nothing uploaded');
    const v = tables[CONTENT][REC];
    assert.equal(v[XF.thumbnailStatus], 'Failed');
    assert.match(String(v[XF.error]), /1536x864/);
  } finally { f.restore(); }
});

test('content.thumbnail revise: edits the current image, saves only while the claim is current', { skip }, async () => {
  await connectFrame();
  const f = fakes();
  const cur = `https://next.frame.io/project/${P}/view/aaaaaaaa-0000-0000-0000-000000000001`;
  const claim = { [XF.thumbnailStatus]: 'Generating', [XF.finalThumbnailUrl]: cur, [TF.previousThumb]: cur, [TF.revisionText]: 'Make the text red', [TF.revisionId]: 'req-000000000001' };
  try {
    tables = { [CONTENT]: { [REC]: video(claim) } };
    const out = await contentThumbnailStage(await ctxFor('content.thumbnail', { mode: 'revise', requestId: 'req-000000000001' }));
    assert.equal(out.file, 'NEWTHUMB');
    const req = f.ai[0];
    assert.deepEqual(req.tool_choice, { type: 'image_generation' });
    assert.deepEqual(req.tools.map((t: any) => t.type), ['image_generation'], 'no web search on a revision');
    assert.match(req.input[0].content[0].text, /Requested changes \(apply these visual instructions\): Make the text red/);
    assert.ok(f.log.some((x) => x.url.includes('/files/aaaaaaaa-0000-0000-0000-000000000001?')), 'the current thumbnail is read from Frame.io');
    assert.equal(f.log.find((x) => x.url.includes('/local_upload'))!.body.data.name, 'the-ai-system-that-runs-my-agency-revision-000000000001.png');
    const v = tables[CONTENT][REC];
    assert.equal(v[XF.thumbnailStatus], 'Needs Review');
    assert.match(String(v[XF.finalThumbnailUrl]), /view\/bbbbbbbb/);
    assert.equal(v[TF.previousThumb], cur, 'the previous thumbnail is kept');
    // A newer request replaced this one: nothing generated, nothing saved.
    tables = { [CONTENT]: { [REC]: video({ ...claim, [TF.revisionId]: 'req-newer' }) } };
    const stale = await contentThumbnailStage(await ctxFor('content.thumbnail', { mode: 'revise', requestId: 'req-000000000001' }));
    assert.match(String(stale.message), /no longer current/);
    assert.equal(f.ai.length, 1);
  } finally { f.restore(); }
});

test('content.youtube_details: AI title and the channel description with chapters; the template without an OpenAI key', { skip }, async () => {
  const f = fakes();
  try {
    tables = { [CONTENT]: { [REC]: video({ [TF.chapters]: '0:00 Intro', [CF.transcript]: 'the transcript' }) } };
    await contentYoutubeDetailsStage(await ctxFor('content.youtube_details'));
    assert.equal(f.ai.length, 1);
    assert.equal(f.ai[0].text.format.name, 'youtube_metadata');
    assert.match(String(f.ai[0].input), /Video context: the transcript/);
    let v = tables[CONTENT][REC];
    assert.equal(v[CF.ytTitle], 'How I Run My Agency With AI (Full Walkthrough)');
    assert.ok(String(v[XF.youtubeDescription]).startsWith('This is one part of the system. https://www.youtube.com/watch?v=PhPoRP3eyMc'));
    assert.match(String(v[XF.youtubeDescription]), /Chapters:\n0:00 Intro/);
    assert.match(String(v[XF.message]), /^AI prepared the YouTube title/);
    tables = { [CONTENT]: { [REC]: video() } };
    await contentYoutubeDetailsStage(await ctxFor('content.youtube_details', {}, false));
    assert.equal(f.ai.length, 1, 'no OpenAI call without a key');
    v = tables[CONTENT][REC];
    assert.equal(v[CF.ytTitle], 'The AI System That Runs My Agency');
    assert.match(String(v[XF.message]), /channel template/);
  } finally { f.restore(); }
});

import { mainPrompt, pickMainLook, MAIN_STYLE, styleRefs as styleRefs2 } from '../src/hq/contentThumb.js';
test('Main thumbnails follow Alex\'s past Main style and still rotate', () => {
  const p = mainPrompt('Cold Email Explained', 'ctx', pickMainLook(0), 'COLD EMAIL');
  assert.match(p, /MAIN STYLE/); assert.match(p, /REQUIRED LOOK/); assert.match(p, /"COLD EMAIL"/); assert.match(p, /glasses/);
  // 2026-12-10: no two neighbours alike; 7 different formats; only one of them has an app card.
  for (let n = 0; n < 20; n++) {
    const a = pickMainLook(n), b = pickMainLook(n + 1);
    assert.notEqual(a.background, b.background); assert.notEqual(a.face, b.face); assert.notEqual(a.layout, b.layout);
  }
  assert.equal(new Set([0, 1, 2, 3, 4, 5, 6].map((n) => pickMainLook(n).layout)).size, 7);
  assert.equal([0, 1, 2, 3, 4, 5, 6].filter((n) => /app card that fits/.test(pickMainLook(n).layout)).length, 1);
});
test('the Main reference is never used for other channels', () => {
  const img = (id: string, t: string) => ({ id, name: id, mediaType: 'image/jpeg', downloadUrl: 'https://x.frame.io/a', updatedAt: t } as any);
  const refs = styleRefs2([img('8843b455-1097-4b05-9e2a-02d8e72cde45', '2026-01-01'), img(MAIN_STYLE, '2026-12-09')], 'p');
  assert.equal(refs.length, 1);
});
