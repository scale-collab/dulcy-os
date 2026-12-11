// The Content Center in the engine, step 4: newsletter preview, Framer blog draft, Instagram Story sequences,
// Sienna's Sync Frame.io from her task link (contentPublish.ts, contentStoryJob.ts, contentStories.ts, taskLink.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { JobContext } from '../src/context.js';
import type { Job } from '../src/queue.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { DF, DISTRIBUTION, decideDraft } from '../src/hq/contentActions.js';
import { CLOSE_NEWSLETTER_FIELD, framerBody, framerDraft, newsletterPreview, relayHeader, subscriberEmails } from '../src/hq/contentPublish.js';
import sharp from 'sharp';
import { FR_PARENT, dayCta, STORY_LIBRARY, assignFrames, contentStoryStage, lookAlike, madeUpNumbers, numbersIn, nyIso, parseStoryPlan, photoKey, photoOrder, photoSig, pickPhotos, storyPhotos, parseGuide, guideHtml, assetPrompt, storyPrompt, storyWeek, type Photo, type Sig } from '../src/hq/contentStoryJob.js';
import { CF_STORIES, FR, SQ, STORY_FRAMES, STORY_SEQ, decideStory } from '../src/hq/contentStories.js';
import { startFakeGoogle } from './fakes/google.js';
import { handleStoryImage, storyImageSig } from '../src/hq/storyImage.js';
import { checkTaskUpdate } from '../src/hq/taskLink.js';
import { onFrameSyncRequest, requestFrameSync } from '../src/hq/contentEditor.js';
import { _setFrameioFetch } from '../src/providers/frameio.js';
import { sealSecret } from '../src/instant/secrets.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const DRAFT = 'recDRAFT000000001';
const VID = 'recVIDEO000000001';
const SEQ = 'recSEQ00000000001';
const P = '4dc8ec5f-18e7-4e31-be46-96851ff020c7';
const noN8n = (async () => { throw new Error('no n8n webhook may be called'); }) as unknown as typeof fetch;

test('config: CONTENT_ENGINE=on runs content.story live; the Framer relay defaults to n8n\'s network', () => {
  const c = loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', CONTENT_ENGINE: 'on' } as NodeJS.ProcessEnv);
  assert.ok(c.liveStages.includes('content.story'));
  assert.equal(c.framerRelayUrl, 'http://framer-blog-relay:8787');
  assert.equal(c.framerRelayAuth, undefined);
});

// ---------- pure ----------
test('stories: the week, the New York times, the plan and the photo pick match n8n', () => {
  assert.deepEqual(storyWeek('2026-12-09'), { start: '2026-12-07', end: '2026-12-13' });
  assert.deepEqual(storyWeek('2026-12-13'), { start: '2026-12-07', end: '2026-12-13' }, 'Sunday is the end of its week');
  assert.equal(nyIso('2026-12-09', 9, 0), '2026-12-09T14:00:00.000Z');
  assert.equal(nyIso('2026-07-09', 11, 30), '2026-07-09T15:30:00.000Z', 'summer time');
  const prompt = storyPrompt({ count: 5, mode: 'Evergreen', framework: 'RAPIR', title: 'T', brief: '', source: 'x'.repeat(20000), asset: 'the full video "T" on YouTube' });
  assert.match(prompt, /Use 5 frames\. Mode: Evergreen\. Framework: RAPIR\./);
  assert.match(prompt, /TRUTH RULE: use only facts, numbers/);
  // Alex 2026-12-11: a different call to action each day, simple words, no dashes.
  assert.match(prompt, /TODAY'S CALL TO ACTION \(last frame\): None today/, 'no date given: Wednesday Dec 16, no CTA (SOP: Saturday only)');
  assert.match(prompt, /NO DASHES, EVER/);
  for (const d of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-20']) assert.equal(dayCta(d, { title: 'T', guide: 'G' }).kind, 'none', `${d}: no CTA (SOP: Saturday only)`);
  assert.equal(dayCta('2026-12-19', { title: 'T', guide: 'G' }).kind, 'guide');
  assert.equal(dayCta('2026-12-19', { title: 'T', guide: '' }).kind, 'service', 'no guide doc: DM CALLS');
  assert.match(dayCta('2026-12-19', { title: 'T', guide: 'G' }).text, /never GUIDE/);
  assert.doesNotMatch(prompt, /proof and specificity|Poll, Question, Quiz/);
  assert.match(storyPrompt({ count: 5, mode: 'E', framework: 'A', title: 'T', brief: '', source: 's', asset: 'a', fix: ['17', '26'] }), /numbers that are not in the source: 17, 26\./);
  assert.throws(() => parseStoryPlan({ output_text: 'nope' }, 5, 'T'), /valid story JSON/);
  assert.throws(() => parseStoryPlan({ output_text: JSON.stringify({ frames: [{}, {}, {}] }) }, 5, 'T'), /fewer than four/);
  assert.equal(parseStoryPlan({ output_text: JSON.stringify({ frames: Array(7).fill({}) }) }, 5, 'T').frames.length, 5);
  const photos = storyPhotos([
    { id: 'A', name: 'laptop desk.jpg', type: 'file', status: '', mediaType: 'image/jpeg', viewUrl: '', downloadUrl: '', updatedAt: '2026-01-01' },
    { id: 'B', name: 'gym.png', type: 'file', status: '', mediaType: '', viewUrl: 'https://next.frame.io/project/x/view/B', downloadUrl: '', updatedAt: '2026-02-01' },
    { id: 'V', name: 'clip.mp4', type: 'file', status: '', mediaType: 'video/mp4', viewUrl: '', downloadUrl: '', updatedAt: '' },
    { id: 'F', name: 'Folder', type: 'folder', status: '', mediaType: '', viewUrl: '', downloadUrl: '', updatedAt: '' },
  ]);
  assert.deepEqual(photos.map((p) => [p.id, p.url]), [['A', `https://next.frame.io/project/${P}/A`], ['B', 'https://next.frame.io/project/x/view/B']]);
  const frames = [{ copy: 'a' }, { copy: 'b' }, { copy: 'c' }, { copy: 'd' }];
  const pool = [...photos, { id: 'C', name: 'c.jpg', url: 'https://c', updated: '2026-03-01' }, { id: 'D', name: 'd.jpg', url: 'https://d', updated: '2026-04-01' }];
  const out = assignFrames(frames, pool, '2026-12-09');
  assert.deepEqual(out.map((x) => x.photo.id), ['A', 'B', 'C', 'D']);
  assert.deepEqual(out.map((x) => x.at), ['2026-12-09T14:00:00.000Z', '2026-12-09T16:30:00.000Z', '2026-12-09T18:00:00.000Z', '2026-12-09T20:30:00.000Z']);
  assert.deepEqual([out[0].role, out[3].role, out[1].interactive], ['Hook / Poll', 'CTA', 'None']);
});

test('stories: numbers only from the video (Alex 2026-12-10: "made up results is not optimal")', () => {
  assert.deepEqual(numbersIn('17 meetings in 14 days, 26% replies, $5,000, 5k, three steps'), ['17', '14', '26', '5000', '5000', '3']);
  const src = 'We sent three emails and got 26% replies. Verify 60 percent of the list.';
  assert.deepEqual(madeUpNumbers([{ copy: '26% replies from 3 emails', cta: 'Reply 1' }, { copy: '60% verified' }], src), [], 'numbers the video says (in words too); 1 is fine');
  assert.deepEqual(madeUpNumbers([{ copy: '17 meetings in 14 days' }, { copy: 'pay $0', cta: '4 vs 3 emails' }], src), ['17', '14', '0', '4']);
});

test('stories: least used photos first, never two look-alikes in one sequence (Alex 2026-12-10)', async () => {
  const ph = (id: string): Photo => ({ id, name: `${id}.jpg`, url: `https://next.frame.io/project/x/view/${id}`, updated: '' });
  assert.equal(photoKey('https://next.frame.io/project/x/view/abc-1?x=1'), 'abc-1');
  const order = photoOrder([ph('OLD'), ph('NEW1'), ph('RECENT'), ph('NEW2')], new Map([['OLD', '2026-11-01T14:00:00Z'], ['RECENT', '2026-12-08T14:00:00Z']]), 'seq');
  assert.deepEqual(order.slice(2).map((p) => p.id), ['OLD', 'RECENT'], 'never used first, then the oldest use');
  assert.deepEqual(new Set(order.slice(0, 2).map((p) => p.id)), new Set(['NEW1', 'NEW2']));
  const flat = (v: number): Sig => ({ bits: Array(64).fill(0), color: Array(48).fill(v) });
  const alt = (v: number): Sig => ({ bits: Array.from({ length: 64 }, (_, i) => i % 2), color: Array(48).fill(v) });
  const half = (v: number): Sig => ({ bits: Array.from({ length: 64 }, (_, i) => (i < 32 ? 1 : 0)), color: Array(48).fill(v) });
  const sigs: Record<string, Sig | null> = { A: flat(10), B: flat(15), C: alt(200), D: null, E: half(100) };
  assert.ok(lookAlike(flat(10), flat(15)) && lookAlike(alt(200), alt(100)) && !lookAlike(alt(200), flat(10)) && !lookAlike(alt(200), half(100)));
  const got = await pickPhotos(3, ['A', 'B', 'C', 'D', 'E'].map(ph), async (p) => sigs[p.id]);
  assert.deepEqual(got.map((p) => p.id), ['A', 'C', 'D'], 'B looks like A: skipped');
  assert.deepEqual((await pickPhotos(2, [ph('A'), ph('B')], async (p) => sigs[p.id])).map((p) => p.id), ['A', 'B'], 'a small library still fills');
  await assert.rejects(pickPhotos(5, [ph('A')], async () => null), /Only 1 approved photos are in Frame\.io "Clips We Can Use"/);
  const real = await photoSig(await sharp({ create: { width: 40, height: 60, channels: 3, background: '#336699' } }).jpeg().toBuffer());
  assert.equal(real.bits.length, 64); assert.equal(real.color.length, 48);
});

test('newsletter and Framer: the n8n body, slug, description and audience', () => {
  const b = framerBody('Cold Email: Ünïcode & More!', '# Heading\n\n**Bold** text [link](x) ' + 'word '.repeat(80), new Date('2026-12-07T00:00:00Z'));
  assert.equal(b.slug, 'cold-email-unicode-more');
  assert.ok(b.description.length <= 240 && !/[#*[\]()]/.test(b.description));
  assert.equal(b.date, '2026-12-07T00:00:00.000Z');
  assert.equal(b.author, 'Alexander Woung');
  assert.deepEqual(relayHeader('X-Relay-Token: abc def'), ['X-Relay-Token', 'abc def']);
  assert.equal(relayHeader('no colon'), null);
  assert.deepEqual(subscriberEmails([{ contacts: [{ emails: [{ email: 'A@x.com' }, { email: 'b@x.com' }] }] }, { contacts: [{ emails: [{ email: 'a@x.com' }] }] }]), ['a@x.com', 'b@x.com']);
});

// ---------- HQ: newsletter / Framer through the engine ----------
function draftAt(fields: Record<string, unknown>) {
  const writes: Record<string, unknown>[] = [];
  const at = { async get() { return { id: DRAFT, fields: { ...fields } }; }, async update(_t: string, _i: string, f: Record<string, unknown>) { writes.push(f); Object.assign(fields, f); }, async list() { return []; } };
  return { at, writes };
}
const memDb = { query: async () => ({ rows: [] }) } as unknown as Db;
const engine = { start: async () => 'queued', active: async () => null };

test('newsletter: approved in HQ, the audience is read from Close (every page), nothing sent, no n8n', async () => {
  const { at } = draftAt({ [DF.platform]: 'Newsletter', [DF.outputType]: 'Dulcy Newsletter', [DF.approval]: 'Needs Review', [DF.title]: 'T', [DF.body]: 'Hello\n\nWorld' });
  const calls: any[] = [];
  const fetchImpl = (async (u: string, init: any) => {
    assert.equal(u, 'https://api.close.com/api/v1/data/search/');
    const b = JSON.parse(init.body); calls.push(b);
    assert.equal(b.query.queries[1].field.custom_field_id, CLOSE_NEWSLETTER_FIELD);
    assert.match(init.headers.authorization, /^Basic /);
    return new Response(JSON.stringify(b.cursor
      ? { data: [{ id: 'l2', contacts: [{ emails: [{ email: 'c@x.com' }, { email: 'A@x.com' }] }] }], cursor: null }
      : { data: [{ id: 'l1', contacts: [{ emails: [{ email: 'a@x.com' }, { email: 'b@x.com' }] }] }], cursor: 'NEXT' }));
  }) as unknown as typeof fetch;
  const r = await decideDraft({ at, db: memDb, cfg: { closeApiKey: 'ck' } as any, by: 'Alex', engine, fetchImpl }, DRAFT, 'approve');
  assert.equal(r.status, 200, r.error);
  assert.equal(r.message, 'Approved: branded HTML prepared for 3 subscribed emails from Close. Nothing was sent.');
  assert.equal(calls.length, 2, 'the second page was read');
  assert.equal(calls[1].cursor, 'NEXT');
  // No Close key: refused before anything is written.
  const x = draftAt({ [DF.platform]: 'Newsletter', [DF.outputType]: 'Dulcy Newsletter', [DF.approval]: 'Needs Review', [DF.title]: 'T', [DF.body]: 'B' });
  const no = await decideDraft({ at: x.at, db: memDb, cfg: {} as any, by: 'Alex', engine, fetchImpl: noN8n }, DRAFT, 'approve');
  assert.equal(no.status, 503);
  assert.match(String(no.error), /CLOSE_API_KEY/);
  assert.equal(x.writes.length, 0);
  assert.equal((await newsletterPreview({ at: draftAt({ [DF.platform]: 'Newsletter', [DF.approval]: 'Needs Review', [DF.title]: 'T', [DF.body]: 'B' }).at, cfg: { closeApiKey: 'k' } }, DRAFT) as any).error, 'Approve the newsletter draft before preparing its audience.');
});

test('Framer: with FRAMER_RELAY_AUTH the engine calls the relay with the header and saves the item id; without it, n8n', async () => {
  const fields = { [DF.platform]: 'Framer', [DF.outputType]: 'Blog Post', [DF.approval]: 'Needs Review', [DF.title]: 'My Post', [DF.body]: 'Body text' };
  const { at, writes } = draftAt({ ...fields });
  const sent: any[] = [];
  const fetchImpl = (async (u: string, init: any) => { sent.push({ u, headers: init.headers, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ itemId: 'ITEM1', slug: 'my-post' })); }) as unknown as typeof fetch;
  const cfg = { framerRelayUrl: 'http://relay.test', framerRelayAuth: 'X-Relay-Key: secret' } as any;
  const r = await decideDraft({ at, db: memDb, cfg, by: 'Alex', engine, fetchImpl }, DRAFT, 'approve');
  assert.equal(r.status, 200, r.error);
  assert.equal(sent[0].u, 'http://relay.test/v1/blog-drafts');
  assert.equal(sent[0].headers['X-Relay-Key'], 'secret');
  assert.equal(sent[0].body.slug, 'my-post');
  assert.deepEqual(writes.at(-1), { [DF.externalId]: 'ITEM1', [DF.lastError]: '' });
  const bad = await framerDraft({ at: draftAt({ ...fields, [DF.platform]: 'Blog' }).at, cfg }, DRAFT);
  assert.equal((bad as any).error, 'This action only supports Framer distribution items.');
  // No auth on the server: the n8n flow is still used (and the log says why).
  const logs: unknown[][] = [];
  const db = { query: async (_q: string, p: unknown[]) => { logs.push(p); return { rows: [] }; } } as unknown as Db;
  const n8n: string[] = [];
  const viaN8n = (async (u: string) => { n8n.push(String(u)); return new Response(JSON.stringify({ success: true })); }) as unknown as typeof fetch;
  const r2 = await decideDraft({ at: draftAt({ ...fields }).at, db, cfg: { contentHooks: { FRAMER: 'https://n8n.test/webhook/framer' }, contentWebhookBase: '', n8nApiKey: '', n8nBaseUrl: '' } as any, by: 'Alex', engine, fetchImpl: viaN8n }, DRAFT, 'approve');
  assert.equal(r2.status, 200);
  assert.deepEqual(n8n, ['https://n8n.test/webhook/framer']);
  assert.ok(JSON.stringify(logs).includes('FRAMER_RELAY_AUTH not set'));
  assert.ok(!JSON.stringify(logs).includes('secret'));
});

// ---------- HQ: stories start the engine job ----------
test('stories: "Write again" queues content.story (no n8n); the engine off still calls n8n', async () => {
  const seq: Record<string, unknown> = { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.status]: 'Needs Changes', [SQ.frameLinks]: [] };
  const at = { async get() { return { id: SEQ, fields: { ...seq } }; }, async update(_t: string, _i: string, f: Record<string, unknown>) { Object.assign(seq, f); }, async list() { return []; }, async create() { return 'recX'; } };
  const started: unknown[][] = [];
  const eng = { start: async (...a: unknown[]) => { started.push(a); return 'queued'; }, active: async () => null };
  const r = await decideStory({ at, db: memDb, cfg: {} as any, by: 'Alex', engine: eng as any, fetchImpl: noN8n }, SEQ, 'rewrite');
  assert.equal(r.status, 200, r.error);
  assert.deepEqual(started, [['content.story', SEQ, { video: VID }]]);
  assert.equal(seq[SQ.status], 'Generating');
});

// ---------- Sienna's Sync Frame.io by link ----------
test('task link: sync_frameio is the only action; it runs the engine job, and is refused when the engine is off', async () => {
  assert.deepEqual(checkTaskUpdate({ action: 'sync_frameio' }), { action: 'sync_frameio' });
  assert.match((checkTaskUpdate({ action: 'delete' }) as any).error, /sync_frameio/);
  onFrameSyncRequest(async () => 'engine_off');
  assert.equal((await requestFrameSync(VID)).ok, false);
  const asked: string[] = [];
  onFrameSyncRequest(async (v) => { asked.push(v); return 'queued'; });
  assert.deepEqual(await requestFrameSync(VID), { ok: true, message: 'Frame.io sync started' });
  assert.deepEqual(asked, [VID]);
});

// ---------- content.story end to end, with fakes ----------
let db: Db;
let air: http.Server;
let airUrl = '';
let tables: Record<string, Record<string, Record<string, unknown>>>;
let created: Record<string, unknown>[];
before(async () => {
  if (skip) return;
  db = createPool(url!);
  await migrate(db);
  await db.query(`DELETE FROM story_guides`);
  await db.query(`DELETE FROM story_photo_checks`);
  await db.query(`DELETE FROM story_photo_claims`);
  air = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      const t = u.pathname.split('/').filter(Boolean)[2];
      const body = raw ? JSON.parse(raw) : null;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'PATCH') { for (const r of body.records) Object.assign(tables[t][r.id], r.fields); res.end(JSON.stringify({ records: body.records })); return; }
      if (req.method === 'POST') { const rid = `recNEW${String(created.length).padStart(11, '0')}`; created.push(body.records[0].fields); tables[t][rid] = { ...body.records[0].fields }; res.end(JSON.stringify({ records: [{ id: rid, fields: body.records[0].fields }] })); return; }
      const only = (u.searchParams.get('filterByFormula') ?? '').match(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/)?.[1];
      const rows = only ? (tables[t]?.[only] ? [[only, tables[t][only]]] : []) : Object.entries(tables[t] ?? {});
      res.end(JSON.stringify({ records: rows.map(([id, fields]) => ({ id, fields })) }));
    });
  });
  await new Promise<void>((r) => air.listen(0, '127.0.0.1', () => r()));
  airUrl = `http://127.0.0.1:${(air.address() as AddressInfo).port}`;
});
after(async () => { _setFrameioFetch(undefined); if (skip) return; air.close(); await db.end(); });

function cfg(extra: Record<string, string> = {}): Config {
  return { ...loadConfig({ ...extra, ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', CONTENT_ENGINE: 'on', AIRTABLE_API_KEY: 'k', AIRTABLE_BASE_URL: airUrl, OPENAI_API_KEY: 'sk-test',
    OPENAI_BASE_URL: 'https://openai.test', FRAMEIO_CLIENT_ID: 'cid', FRAMEIO_CLIENT_SECRET: 'csec', FRAMEIO_IMS_URL: 'https://ims.test', FRAMEIO_API_URL: 'https://frame.test/v4' } as NodeJS.ProcessEnv) };
}
async function ctxFor(extra: Record<string, string> = {}) {
  await db.query(`DELETE FROM jobs WHERE kind='content.story' AND record_id=$1`, [SEQ]);
  await db.query(`DELETE FROM story_photo_checks`); await db.query(`DELETE FROM story_photo_claims`);
  const job = (await db.query(`INSERT INTO jobs (kind, record_id, input, dry_run, status, attempts, max_attempts) VALUES ('content.story',$1,$2,false,'running',1,1) RETURNING *`, [SEQ, { video: VID }])).rows[0] as Job;
  return new JobContext(db, cfg(extra), job);
}
function fakes(photoCount: number, plan: unknown, plan2?: unknown, guide: unknown = {}, images?: Record<string, Buffer>) {
  const ai: any[] = [];
  const guides: any[] = [];
  const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
  _setFrameioFetch((async (u: string) => {
    const s = String(u);
    if (s.startsWith('https://ims.test/ims/token/v3')) return ok({ access_token: 'at1', expires_in: 3600, refresh_token: 'rt-2' });
    const file = s.match(/\/files\/([A-Za-z0-9-]+)\?include=media_links\.original/);
    if (file && images?.[file[1]]) return ok({ data: { id: file[1], name: `${file[1]}.jpg`, type: 'file', media_links: { original: { download_url: `https://img.test/${file[1]}.jpg` } } } });
    if (s.includes(`/folders/${STORY_LIBRARY}/children`)) return ok({ data: [{ id: 'SUB1', name: 'Office', type: 'folder' }, { id: 'loose', name: 'x.jpg', type: 'file', media_type: 'image/jpeg' }], links: {} });
    if (s.includes('/folders/SUB1/children')) {
      const page2 = s.includes('after=2');
      const all = Array.from({ length: photoCount }, (_, i) => ({ id: `PH${i}`, name: `photo ${i}.jpg`, type: 'file', media_type: 'image/jpeg', updated_at: `2026-0${(i % 9) + 1}-01` }));
      return ok(page2 ? { data: all.slice(2), links: {} } : { data: all.slice(0, 2), links: all.length > 2 ? { next: '/v4/accounts/ACC/folders/SUB1/children?after=2' } : {} });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, init?: any) => {
    const s = String(u);
    const img = s.match(/^https:\/\/img\.test\/([A-Za-z0-9-]+)\.jpg$/);
    if (img && images?.[img[1]]) return new Response(new Uint8Array(images[img[1]]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    if (s.startsWith('https://openai.test')) { const b = JSON.parse(String(init.body)); if (/one-page guide for viewers/.test(b.input)) { guides.push(b); return ok({ output_text: JSON.stringify(guide) }); } ai.push(b); return ok({ output_text: JSON.stringify(ai.length > 1 && plan2 ? plan2 : plan) }); }
    return realFetch(u, init);
  }) as typeof fetch;
  return { ai, guides, restore: () => { globalThis.fetch = realFetch; } };
}
const plan = { sequenceTitle: 'Week story', frames: [1, 2, 3, 4].map((n) => ({ frameNumber: n, role: n === 1 ? 'Hook / Poll' : 'Value', copy: `copy ${'abcd'[n - 1]}`, interactiveElement: n === 1 ? 'Question' : 'None', cta: '', visualPrompt: 'office' })) };

test('content.story: plans with OpenAI, picks photos from every page, writes 4 Draft frames, sequence Needs Review', { skip }, async () => {
  await db.query(`INSERT INTO hq_frameio (id, sealed_token, account_id, account_name) VALUES (1,$1,'ACC','Alexander Woung') ON CONFLICT (id) DO UPDATE SET sealed_token=EXCLUDED.sealed_token, account_id='ACC'`, [sealSecret('x'.repeat(40), 'frameio', 'rt-1')]);
  created = [];
  tables = {
    [STORY_SEQ]: { [SEQ]: { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true } },
    [CONTENT]: { [VID]: { [CF.title]: 'My video', [CF.transcript]: 'the words' } },
    [STORY_FRAMES]: { recOLDFRAME000001: { [FR.photo]: `https://next.frame.io/project/${P}/PH4`, [FR.at]: '2026-12-08T14:00:00.000Z' } },
  };
  const net = fakes(6, plan);
  try {
    const out = await contentStoryStage(await ctxFor());
    assert.equal((out as any).frames, 4);
    assert.equal(net.ai.length, 1);
    assert.equal(net.ai[0].model, 'gpt-5.6');
    assert.deepEqual(net.ai[0].text, { format: { type: 'json_object' } });
    assert.equal(created.length, 4);
    assert.deepEqual(created.map((f) => f[FR.status]), Array(4).fill('Draft'));
    assert.deepEqual(created[0][FR.sequence], [SEQ]);
    assert.deepEqual(created[0][FR_PARENT], [VID]);
    assert.ok(!created.some((f) => String(f[FR.photo]).endsWith('/PH4')), 'the photo used before goes last');
    assert.match(net.ai[0].input, /Offer nothing: no template, audit, call, guide or freebie\./, 'not Saturday: no call to action');
    assert.equal(new Set(created.map((f) => f[FR.photo])).size, 4);
    const s = tables[STORY_SEQ][SEQ];
    assert.equal(s[SQ.status], 'Needs Review');
    assert.equal(s[SQ.generate], false);
    assert.equal(s[SQ.error], '');
  } finally { net.restore(); }
});

test('content.story: too few photos sets the sequence Failed with the reason (n8n left it Generating)', { skip }, async () => {
  created = [];
  tables[STORY_SEQ][SEQ] = { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true };
  tables[STORY_FRAMES] = {};
  const net = fakes(2, plan);
  try {
    await assert.rejects(contentStoryStage(await ctxFor()), /Only 3 approved photos are in Frame\.io/);
    assert.equal(tables[STORY_SEQ][SEQ][SQ.status], 'Failed');
    assert.match(String(tables[STORY_SEQ][SEQ][SQ.error]), /Only 3 approved/);
    assert.equal(created.length, 0);
  } finally { net.restore(); }
});

test('content.story: made-up numbers are written again once; twice and it stops (Alex 2026-12-10)', { skip }, async () => {
  const bad = { ...plan, frames: plan.frames.map((x, i) => (i === 1 ? { ...x, copy: '17 meetings in 14 days' } : x)) };
  for (const [second, ok] of [[plan, true], [bad, false]] as const) {
    created = [];
    tables[STORY_SEQ][SEQ] = { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true };
    tables[STORY_FRAMES] = {};
    const net = fakes(6, bad, second);
    try {
      if (ok) {
        await contentStoryStage(await ctxFor());
        assert.equal(net.ai.length, 2);
        assert.match(net.ai[1].input, /numbers that are not in the source: 17, 14\./);
        assert.equal(created.length, 4);
        assert.ok(!created.some((f) => /17/.test(String(f[FR.copy]))));
      } else {
        await assert.rejects(contentStoryStage(await ctxFor()), /numbers that are not in the video \(17, 14\), twice/);
        assert.equal(tables[STORY_SEQ][SEQ][SQ.status], 'Failed');
        assert.equal(created.length, 0);
      }
    } finally { net.restore(); }
  }
});

test('stories: the CTA guide is made only from the video (Alex 2026-12-10: "it needs to create the asset to send")', () => {
  assert.match(assetPrompt({ title: 'T', source: 'src' }), /Use only what the video says/);
  const src = 'Send three emails. Verify the list. Reply rates rise.';
  const g = parseGuide({ output_text: JSON.stringify({ title: 'Cold email basics', intro: 'What works.', points: [{ heading: 'Send 3 emails', text: 'Three is enough.' }, { heading: 'Verify', text: 'Clean lists.' }, { heading: 'Proof', text: 'We got 17 meetings.' }] }) }, src);
  assert.deepEqual(g?.points.map((p) => p.heading), ['Send 3 emails', 'Verify'], 'a point with a made-up number is dropped');
  assert.equal(parseGuide({ output_text: JSON.stringify({ title: 'T', points: [{ heading: 'a', text: '17 meetings' }, { heading: 'b', text: 'ok' }] }) }, src), null, 'fewer than 2 points: no guide');
  assert.equal(parseGuide({ output_text: 'nope' }, src), null);
  const html = guideHtml(g!, 'https://youtu.be/x');
  assert.match(html, /<h1>Cold email basics<\/h1>/);
  assert.match(html, /Watch the full video:<\/b> <a href="https:\/\/youtu.be\/x">/);
  assert.equal(guideHtml({ title: '<b>', intro: '', points: [] }, '').includes('<h1>&lt;b&gt;</h1>'), true);
});

test('content.story: makes the guide doc once per video, shares it view-only, the CTA offers it', { skip }, async () => {
  const google = await startFakeGoogle();
  const extra = { GOOGLE_KEY_FILE: google.keyFile, GOOGLE_SHEETS_BASE_URL: google.url };
  const guide = { title: 'Cold email basics', intro: 'What works.', points: [{ heading: 'First', text: 'the words' }, { heading: 'Next', text: 'more words' }] };
  try {
    await db.query(`DELETE FROM story_guides`);
    created = [];
    tables[STORY_SEQ] = { [SEQ]: { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-12', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true } };
    tables[CONTENT][VID] = { [CF.title]: 'My video', [CF.transcript]: 'the words', [CF_STORIES]: [SEQ] };
    tables[STORY_FRAMES] = {};
    let net = fakes(6, plan, undefined, guide);
    try {
      await contentStoryStage(await ctxFor(extra));
      assert.equal(net.guides.length, 1);
      assert.equal(google.docs.length, 1);
      assert.match(google.docs[0], /application\/vnd.google-apps.document/);
      assert.match(google.docs[0], /<h2>First<\/h2>/);
      assert.deepEqual(google.shares.map((x) => x.body), [{ role: 'reader', type: 'anyone' }]);
      const s = tables[STORY_SEQ][SEQ];
      assert.equal(s[SQ.asset], 'https://docs.google.com/document/d/doc-1/view');
      assert.match(String(s[SQ.notes]), /Guide: "Cold email basics" https:\/\/docs.google.com\/document\/d\/doc-1\/view/);
      assert.match(net.ai[0].input, /Offer the free guide "Cold email basics" in plain words/, 'Saturday: the guide, with its own keyword');
      assert.match(String(s[SQ.notes]), /\(reply the word in the last frame → send this link\)/);
    } finally { net.restore(); }
    // The video's next sequence reuses the doc: no second guide, no second doc.
    created = [];
    tables[STORY_SEQ][SEQ][SQ.status] = 'Generating';
    net = fakes(6, plan, undefined, guide);
    try {
      await contentStoryStage(await ctxFor(extra));
      assert.equal(net.guides.length, 0);
      assert.equal(google.docs.length, 1);
      assert.match(net.ai[0].input, /Offer the free guide "Cold email basics"/);
    } finally { net.restore(); }
  } finally { google.close(); }
});

test('content.story: each frame gets its finished 1080x1920 image at a signed link; look-alike photos are skipped', { skip }, async () => {
  // PH0 and PH1 are the same blue shot; the others differ.
  const shots = [['#2050a0', 0], ['#2252a2', 0], ['#c03020', 1], ['#20a040', 2], ['#e0c020', 3], ['#8020a0', 4], ['#202020', 5]] as const;
  const images: Record<string, Buffer> = {};
  for (const [i, [c, k]] of shots.entries()) {
    const svg = `<svg width="300" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="300" height="400" fill="${c}"/><rect x="${k * 50}" y="0" width="40" height="400" fill="#fff"/><rect x="0" y="${k * 60}" width="300" height="50" fill="#000"/></svg>`;
    images[i === 6 ? 'loose' : `PH${i}`] = await sharp(Buffer.from(svg)).jpeg().toBuffer();
  }
  created = [];
  tables[STORY_SEQ] = { [SEQ]: { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true } };
  tables[CONTENT][VID] = { [CF.title]: 'My video', [CF.transcript]: 'the words' };
  tables[STORY_FRAMES] = {};
  await db.query('DELETE FROM story_images');
  const net = fakes(6, plan, undefined, {}, images);
  try {
    await contentStoryStage(await ctxFor());
    const ids = Object.keys(tables[STORY_FRAMES]);
    assert.equal(ids.length, 4);
    const used = ids.map((id) => String(tables[STORY_FRAMES][id][FR.photo]).split('/').pop());
    assert.ok(!(used.includes('PH0') && used.includes('PH1')), `the two blue look-alikes are never together: ${used}`);
    const rows = (await db.query('SELECT frame_id, jpeg FROM story_images ORDER BY frame_id')).rows;
    assert.deepEqual(rows.map((r) => r.frame_id).sort(), ids.sort());
    const meta = await sharp(rows[0].jpeg).metadata();
    assert.deepEqual([meta.width, meta.height, meta.format], [1080, 1920, 'jpeg']);
    const link = String(tables[STORY_FRAMES][ids[0]][FR.image]);
    assert.match(link, new RegExp(`/story-image/${ids[0]}\\.jpg\\?s=[A-Za-z0-9_-]{32}&v=`));
    assert.match(String(tables[STORY_SEQ][SEQ][SQ.notes]), /Finished images: 4 of 4/);
    // The link serves the image; a wrong signature gets nothing.
    const serve = async (path: string) => {
      let status = 0; let body: Buffer | undefined;
      const res: any = { writeHead: (s: number) => { status = s; }, end: (b?: Buffer) => { body = b; } };
      const handled = await handleStoryImage(db, cfg(), { method: 'GET' } as any, res, new URL(path, 'https://engine.test'));
      return { handled, status, body };
    };
    const good = await serve(`/story-image/${ids[0]}.jpg?s=${storyImageSig(cfg().engineSecret, ids[0])}`);
    assert.deepEqual([good.handled, good.status, good.body?.length], [true, 200, rows.find((r) => r.frame_id === ids[0]).jpeg.length]);
    assert.equal((await serve(`/story-image/${ids[0]}.jpg?s=${'x'.repeat(32)}`)).status, 404);
    assert.equal((await serve('/other')).handled, false);
  } finally { net.restore(); }
});

test('content.story_layout (Alex 2026-12-11): every frame\'s image is made again with the words off faces; old checks get faces', { skip }, async () => {
  const { storyLayoutStage, LAYOUT_DONE } = await import('../src/hq/contentStoryJob.js');
  const images: Record<string, Buffer> = {};
  const shots = ['#c03020', '#20a040', '#e0c020', '#8020a0', '#2050a0', '#202020', '#f0a0c0'];
  images['fa8e70be-c6cf-4d25-a42a-978de36df63a'] = await sharp({ create: { width: 300, height: 400, channels: 3, background: '#808080' } }).jpeg().toBuffer(); // Alex's reference photo
  for (const [k, c] of shots.entries()) images[k === 6 ? 'loose' : `PH${k}`] = await sharp(Buffer.from(`<svg width="300" height="400" xmlns="http://www.w3.org/2000/svg"><rect width="300" height="400" fill="${c}"/><rect x="${k * 40}" y="0" width="40" height="400" fill="#fff"/><rect x="0" y="${k * 55}" width="300" height="50" fill="#000"/></svg>`)).jpeg().toBuffer();
  created = [];
  tables[STORY_SEQ] = { [SEQ]: { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true } };
  tables[CONTENT][VID] = { [CF.title]: 'My video', [CF.transcript]: 'the words' };
  tables[STORY_FRAMES] = {};
  await db.query('DELETE FROM story_images');
  const net = fakes(6, plan, undefined, {}, images);
  try {
    await contentStoryStage(await ctxFor());
    const ids = Object.keys(tables[STORY_FRAMES]);
    tables[STORY_SEQ][SEQ][SQ.frameLinks] = ids;
    tables[STORY_SEQ][SEQ][SQ.notes] = 'Written v9 (Mix day). Topic: "x". Photos: checked. Finished images: 4 of 4.';
    // A check made before faces were looked at.
    await db.query(`UPDATE story_photo_checks SET result = result - 'faces'`);
    const before = String(tables[STORY_FRAMES][ids[0]][FR.image]);
    const aiBefore = net.ai.length;
    await db.query(`DELETE FROM jobs WHERE kind='content.story_layout'`);
    const job = (await db.query(`INSERT INTO jobs (kind, record_id, input, dry_run, status, attempts, max_attempts) VALUES ('content.story_layout',$1,'{}',false,'running',1,1) RETURNING *`, [SEQ])).rows[0] as Job;
    const out = await storyLayoutStage(new JobContext(db, cfg(), job));
    assert.match(String(out.message), /4 of 4 story images placed again/);
    assert.notEqual(String(tables[STORY_FRAMES][ids[0]][FR.image]), before, 'a new image link');
    assert.ok(net.ai.length > aiBefore, 'the old checks were looked at again');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM story_photo_checks WHERE result ? 'faces'`)).rows[0].n >= 4, true);
    assert.match(String(tables[STORY_SEQ][SEQ][SQ.notes]), LAYOUT_DONE);
    assert.match(String(tables[STORY_SEQ][SEQ][SQ.notes]), /layout v3\)\. Finished images: 4 of 4/);
  } finally { net.restore(); }
});

test('content.story: one guide per video even when its sequences are written at the same time (2026-12-11)', { skip }, async () => {
  const { GuideClaims } = await import('../src/hq/contentStoryJob.js');
  const vid = 'recGUIDERACE00001';
  await db.query(`DELETE FROM story_guides WHERE video_id=$1`, [vid]);
  const a = new GuideClaims(db, vid), b = new GuideClaims(db, vid), c = new GuideClaims(db, vid);
  const wins = await Promise.all([a.claim(), b.claim(), c.claim()]);
  assert.equal(wins.filter(Boolean).length, 1, 'only one of three makes the doc');
  assert.deepEqual(await b.read(), { status: 'making', url: '', title: '' }, 'the others wait');
  await a.done('https://docs.google.com/document/d/x/view', 'Guide');
  assert.deepEqual(await c.read(), { status: 'done', url: 'https://docs.google.com/document/d/x/view', title: 'Guide' });
  assert.equal(await c.claim(), false, 'a finished guide is never made again');
  await a.failed();
  assert.equal(await b.claim(), true, 'a failed guide can be tried again');
  assert.equal(await c.claim(), false);
  await db.query(`UPDATE story_guides SET updated_at = now() - interval '11 minutes' WHERE video_id=$1`, [vid]);
  assert.equal(await c.claim(), true, 'a claim stuck over 10 minutes is taken over');
});

test('content.story v2 (2026-12-11): the day type, no photo used within 4 weeks, trading screenshots skipped, photos claimed', { skip }, async () => {
  created = [];
  tables = {
    [STORY_SEQ]: {
      [SEQ]: { [SQ.name]: 'S', [SQ.parent]: [VID], [SQ.date]: '2026-12-09', [SQ.frames]: 4, [SQ.status]: 'Generating', [SQ.generate]: true },
      recSEQBEFORE00001: { [SQ.name]: 'Other · Story 1', [SQ.date]: '2026-12-08', [SQ.status]: 'Needs Review', [SQ.notes]: 'Written v9 (Credibility day). Topic: "Why replies stall".' },
    },
    [CONTENT]: { [VID]: { [CF.title]: 'My video', [CF.transcript]: 'the words' } },
    [STORY_FRAMES]: {
      recOLDFRAME000001: { [FR.photo]: `https://next.frame.io/project/${P}/PH4`, [FR.at]: '2026-11-20T14:00:00.000Z' },
      recOLDFRAME000002: { [FR.photo]: `https://next.frame.io/project/${P}/PH6`, [FR.at]: '2026-12-30T14:00:00.000Z', [FR.status]: 'Needs Changes' },
    },
  };
  const net = fakes(8, plan);
  try {
    const ctx = await ctxFor();
    const trading = { kind: 'trading', alex: false, use: true, crop: null, quality: 8, reason: 'NVIDIA chart' };
    for (const id of ['PH0', 'PH1']) await db.query(`INSERT INTO story_photo_checks (photo_id, result) VALUES ($1,$2)`, [id, JSON.stringify(trading)]);
    await db.query(`INSERT INTO story_photo_checks (photo_id, result) VALUES ('PH3',$1)`, [JSON.stringify({ ...trading, kind: 'personal', use: false })]);
    await db.query(`INSERT INTO story_photo_claims (photo_id, seq_id, story_date) VALUES ('PH2','recSEQOTHER000001','2026-12-30')`);
    await contentStoryStage(ctx);
    const used = created.map((f) => String(f[FR.photo]).split('/').pop()).sort();
    assert.deepEqual(used, ['PH5', 'PH6', 'PH7', 'loose'], 'PH4 (19 days before) and PH2 (claimed 21 days after) wait; PH0/PH1 trading and PH3 not usable; a replaced frame does not hold PH6');
    assert.match(net.ai[0].input, /TODAY'S STORY TYPE: Educational\./, 'Wednesday is Educational');
    assert.match(net.ai[0].input, /does NOT have to be about the video/);
    assert.match(net.ai[0].input, /FRAME 1 opens a conversation.*poll question.*real question.*DM questions/);
    assert.match(net.ai[0].input, /Already covered in the last 4 weeks and this week \(newest first\): Why replies stall\. Do not repeat/);
    assert.match(String(tables[STORY_SEQ][SEQ][SQ.notes]), /^Written v9 \(Educational day; .*Topic: "Week story"\..*none used within 28 days/);
    const claims = (await db.query(`SELECT photo_id FROM story_photo_claims WHERE seq_id=$1 ORDER BY photo_id`, [SEQ])).rows.map((r) => r.photo_id);
    assert.deepEqual(claims, ['PH5', 'PH6', 'PH7', 'loose']);
  } finally { net.restore(); }
});

test('stories (Alex 2026-12-11): no writer labels, no "Quick question." opener, the ask shown once, one part of the video per story', async () => {
  const { cleanFrame, storyPart, storyPrompt } = await import('../src/hq/contentStoryJob.js');
  assert.equal(cleanFrame({ copy: 'Talking head: I was rewriting a cold email.\n\nOne thing stopped me.' }, false).copy, 'I was rewriting a cold email.\n\nOne thing stopped me.');
  const f1 = cleanFrame({ copy: 'Quick question.\n\nDo you work out inbox count first?\n\nReply YES or NO.', cta: 'Reply YES or NO.' }, true);
  assert.equal(f1.copy, 'Do you work out inbox count first?\n\nReply YES or NO.');
  assert.equal(f1.cta, '', 'the ask is in the words already, so no second small line');
  assert.equal(cleanFrame({ copy: 'Quick poll: do you write your own emails?', cta: 'Reply YES or NO.' }, true).copy, 'Do you write your own emails?');
  assert.equal(cleanFrame({ copy: 'Would you say it out loud?', cta: 'Reply YES or NO.' }, true).cta, 'Reply YES or NO.');
  assert.deepEqual(storyPart('I Rewrote Bad Cold Emails Live · Story 3', 3), { n: 3, of: 3 });
  assert.equal(storyPart('One story', 1), undefined);
  const p = storyPrompt({ count: 5, mode: 'Evergreen', framework: 'Auto', title: 'T', brief: '', source: 'S', asset: 'A', date: '2026-12-20', part: { n: 2, of: 3 } });
  assert.match(p, /story 2 of 3/);
  assert.doesNotMatch(p, /Quick poll:|starts with "Talking head:"/);
});
