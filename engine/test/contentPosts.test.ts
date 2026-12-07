// The Content Center in the engine, step 3: posts pack, OpusClip scheduling, clip review (contentPosts.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { JobContext } from '../src/context.js';
import type { Job } from '../src/queue.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { CLIPS, KL, XF } from '../src/hq/content.js';
import { DF, DISTRIBUTION, runContentAction, scheduleDraft } from '../src/hq/contentActions.js';
import { JF } from '../src/hq/contentJobs.js';
import { RF, reviewClip } from '../src/hq/contentReview.js';
import { ACCOUNTS, buildRecords, contentDistributionStage, contentScheduleStage, freshMedia, parseDrafts, scheduleBody, selectClips, specsFor, type PackClip } from '../src/hq/contentPosts.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const VID = 'recVIDEOPOSTS0001';
const C1 = 'recCLIP0000000001', C2 = 'recCLIP0000000002';
const DEDUP = 'fld0oIDz5WT2Q7vjm';
const clip = (recordId: string, score: number, extra: Partial<PackClip> = {}): PackClip => ({ recordId, clipId: `P1.${recordId}`, name: recordId, url: `https://signed-ext.cdn.opus.pro/x/${recordId}`, hook: '', caption: '', transcript: 't', score, ...extra });
const snap = (status: string, version = 1) => JSON.stringify({ id: C1, parentId: VID, projectId: 'PABC', originalClipId: 'c1', mode: 'current-render-v1', version, status,
  final: { clipId: 'c1', reviewGeneration: 'g1', renderReady: true, url: 'https://signed-ext.cdn.opus.pro/a/PABC/c.c1/v.mp4', transcript: 'clip words' } });

// ---------- pure ----------
test('posts pack: the channel mapping, the clip pick and the forgiving parse match n8n', () => {
  assert.deepEqual(specsFor(['X / Twitter', 'Newsletter'], 'Alex Woung').map((x) => `${x.platform}/${x.outputType}`), ['X/Value Post', 'X/Thread', 'Newsletter/Dulcy Newsletter']);
  assert.equal(specsFor(['Newsletter'], 'Alex Woung Raw')[0].outputType, 'Client Newsletter');
  assert.deepEqual(selectClips([clip(C1, 90), clip(C2, 95), clip('recCLIP0000000003', 50)], 85, 5).map((c) => c.recordId), [C2, C1]);
  assert.throws(() => selectClips([clip(C1, 50)], 85, 3), /Approve at least one qualifying clip/);
  assert.throws(() => selectClips([clip(C1, 90, { transcript: '' })], 85, 3), /actual transcript/);
  const d = parseDrafts('```json\n{"result":{"drafts":[{"platform":"X","output_type":"Thread","copy":"1/ hi","clipRecordId":""}]}}\n```');
  assert.deepEqual(d, [{ clipRecordId: '', platform: 'X', outputType: 'Thread', title: '', body: '1/ hi', mediaUrl: '' }]);
  assert.throws(() => parseDrafts('sorry, no'), /AI returned no usable distribution drafts/);
});

test('posts pack: one row per expected output, the clip media forced, nothing duplicated or invented', () => {
  const specs = specsFor(['Instagram', 'LinkedIn'], 'Alex Woung');
  const clips = [clip(C1, 90)];
  const drafts = [{ clipRecordId: C1, platform: 'Instagram', outputType: 'Reel', title: 'R', body: 'reel', mediaUrl: 'https://elsewhere' }, { clipRecordId: '', platform: 'LinkedIn', outputType: 'Value Post', title: 'L', body: 'post', mediaUrl: '' }];
  const { records } = buildRecords({ parentId: VID, channel: 'Alex Woung', specs, clips, drafts, existing: new Set(), allowedMedia: [] });
  assert.equal(records.length, 2);
  assert.equal(records[0][DF.media], clips[0].url, 'a clip post always carries its own clip');
  assert.equal(records[0][DEDUP], `${VID}|${C1}|Instagram|Reel`);
  assert.deepEqual(records[0][DF.clip], [C1]);
  assert.equal(records[1][DEDUP], `${VID}|long-form|LinkedIn|Value Post`);
  assert.equal(records[1][DF.approval], 'Needs Review');
  assert.equal(buildRecords({ parentId: VID, channel: 'Alex Woung', specs, clips, drafts, existing: new Set([`${VID}|${C1}|Instagram|Reel`]), allowedMedia: [] }).records.length, 1, 'an existing key is skipped');
  assert.throws(() => buildRecords({ parentId: VID, channel: 'Alex Woung', specs, clips, drafts: [drafts[0]], existing: new Set(), allowedMedia: [] }), /omitted a required selected output/);
  assert.throws(() => buildRecords({ parentId: VID, channel: 'Alex Woung', specs, clips, drafts: [...drafts, { ...drafts[1], platform: 'Reddit', outputType: 'Discussion Draft' }], existing: new Set(), allowedMedia: [] }), /unselected platform/);
  assert.throws(() => buildRecords({ parentId: VID, channel: 'Alex Woung', specs, clips, drafts: [drafts[0], { ...drafts[1], mediaUrl: 'https://made-up' }], existing: new Set(), allowedMedia: [] }), /media URL not in the verified source/);
});

test('scheduling: the OpusClip body, and the refusals', () => {
  const acc = [{ postAccountId: ACCOUNTS['Alex Woung'].Instagram, subAccountId: 'SUB' }, { postAccountId: ACCOUNTS['Alex Woung'].YouTube, subAccountId: '' }];
  const base = { platform: 'Instagram', channel: 'Alex Woung', title: 'T', body: 'B', publishAt: '2030-01-01T15:00:00.000Z', clipIdent: 'PABC.c9', accounts: acc, now: Date.parse('2026-12-07T00:00:00Z') };
  const ok = scheduleBody(base);
  assert.ok('body' in ok);
  assert.deepEqual((ok as any).body, { projectId: 'PABC', clipId: 'c9', postAccountId: ACCOUNTS['Alex Woung'].Instagram, subAccountId: 'SUB', postDetail: { title: 'T', custom: { description: 'B', privacy: 'public' }, mediaType: 'video' }, publishAt: '2030-01-01T15:00:00.000Z' });
  assert.match((scheduleBody({ ...base, publishAt: '2020-01-01T00:00:00Z' }) as any).error, /time passed/);
  assert.match((scheduleBody({ ...base, channel: 'Alex Woung Raw' }) as any).error, /Raw Instagram account is not connected/);
  assert.match((scheduleBody({ ...base, accounts: [{ ...acc[0], subAccountId: '' }] }) as any).error, /subAccountId/);
  assert.match((scheduleBody({ ...base, clipIdent: 'nope' }) as any).error, /valid OpusClip Clip ID/);
});

test('clip review: the OpusClip copy is checked the way n8n checked it', () => {
  const x = { id: 'PABC.c1', projectId: 'PABC', renderAsVideoFile: { pending: false }, text: 'words', uriForExport: 'https://signed-ext.cdn.opus.pro/a/PABC/c.c1/v.mp4' };
  assert.equal(freshMedia(x, 'PABC', 'c1', 'n').url, x.uriForExport);
  assert.throws(() => freshMedia({ ...x, renderAsVideoFile: { pending: true } }, 'PABC', 'c1', 'n'), /not finished rendering/);
  assert.throws(() => freshMedia({ ...x, uriForExport: 'https://evil.example/PABC/c.c1/' }, 'PABC', 'c1', 'n'), /Wrong media origin/);
  assert.throws(() => freshMedia({ ...x, id: 'PABC.c2' }, 'PABC', 'c1', 'n'), /Wrong rendered clip/);
});

// ---------- HQ buttons: engine path ----------
test('HQ: Generate posts and Schedule queue engine jobs; no n8n field, no webhook', async () => {
  const video: Record<string, unknown> = { [CF.title]: 'T', [CF.ideaDecision]: 'Approved', [CF.script]: 'x', [CF.transcript]: 'words', [XF.clips]: [C1], [XF.distributionChannels]: ['Instagram'] };
  const draft: Record<string, unknown> = { [DF.platform]: 'Instagram', [DF.outputType]: 'Reel', [DF.clip]: [C1], [DF.parent]: [VID], [DF.approval]: 'Approved', [DF.publishing]: 'Draft' };
  const writes: [string, Record<string, unknown>][] = [];
  const at = { async get(t: string) { return t === CONTENT ? { id: VID, fields: { ...video } } : { id: 'recDRAFT000000001', fields: { ...draft } }; }, async update(t: string, _i: string, f: Record<string, unknown>) { writes.push([t, f]); }, async list() { return []; } };
  const db = { query: async () => ({ rows: [] }) } as unknown as Db;
  const started: [string, string, unknown][] = [];
  const engine = { start: async (k: any, id: string, input?: Record<string, unknown>) => { started.push([k, id, input]); return 'queued'; }, active: async () => null };
  const deps = { at, db, cfg: {} as any, by: 'Alex', engine, now: Date.parse('2026-12-07T12:00:00Z'), fetchImpl: (async () => { throw new Error('no webhook may be called'); }) as unknown as typeof fetch };
  assert.equal((await runContentAction(deps, VID, 'posts')).status, 200);
  const sch = await scheduleDraft(deps, 'recDRAFT000000001', '2026-12-09T13:00');
  assert.equal(sch.status, 200);
  assert.deepEqual(started.map((x) => [x[0], x[1]]), [['content.distribution', VID], ['content.schedule', 'opusclip']]);
  assert.ok(!writes.some(([, f]) => XF.action in f), 'no Content Automation Action write');
  assert.equal(writes.find(([t]) => t === DISTRIBUTION)![1][DF.scheduledAt], '2026-12-09T18:00:00.000Z', 'New York time saved');
});

test('HQ: clip approval is recorded by HQ itself (no n8n, no author check), and only on a reviewed copy', async () => {
  let clipFields: Record<string, unknown> = { [KL.name]: 'Clip one', [KL.opusId]: 'PABC.c1', [KL.parent]: [VID], [RF.snapshot]: snap('Needs Review') };
  const at = {
    async get(t: string) { return t === CLIPS ? { id: C1, fields: { ...clipFields } } : { id: VID, fields: { [XF.shortProjectId]: 'PABC' } }; },
    async update(_t: string, _i: string, f: Record<string, unknown>) { clipFields = { ...clipFields, ...f }; }, async list() { return []; },
  };
  const db = { query: async () => ({ rows: [] }) } as unknown as Db;
  const deps = { at, db, cfg: { contentReviewSecret: '' } as any, by: 'Alex', engine: {}, fetchImpl: (async () => { throw new Error('no n8n'); }) as unknown as typeof fetch };
  const ok = await reviewClip(deps, C1, 'approve');
  assert.equal(ok.status, 200, ok.error);
  const s = JSON.parse(String(clipFields[RF.snapshot]));
  assert.equal(s.status, 'Approved');
  assert.equal(s.version, 2);
  assert.deepEqual(s.approval, { projectId: 'PABC', clipId: 'c1', reviewGeneration: 'g1', actor: 'hq:Alex' });
  assert.equal(clipFields[KL.status], 'Approved');
  const again = await reviewClip(deps, C1, 'approve');
  assert.equal(again.status, 409);
  assert.match(String(again.error), /already approved/);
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
      const t = u.pathname.split('/').filter(Boolean)[2];
      const body = raw ? JSON.parse(raw) : null;
      res.setHeader('content-type', 'application/json');
      if (req.method === 'PATCH') { for (const r of body.records) Object.assign(tables[t][r.id], r.fields); res.end(JSON.stringify({ records: body.records })); return; }
      if (req.method === 'POST') { const rid = `recNEW${String(created.length).padStart(11, '0')}`; created.push(body.records[0].fields); tables[t][rid] = { ...body.records[0].fields }; res.end(JSON.stringify({ records: [{ id: rid, fields: body.records[0].fields }] })); return; }
      const fm = u.searchParams.get('filterByFormula') ?? '';
      const all = Object.entries(tables[t] ?? {});
      let rows: [string, Record<string, unknown>][];
      const ids = [...fm.matchAll(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/g)].map((m) => m[1]);
      if (ids.length) rows = all.filter(([id, f]) => ids.includes(id) && (!fm.includes("{Clip Status}='Approved'") || f[KL.status] === 'Approved'));
      else if (fm.startsWith('LEFT({Deduplication Key}')) { const p = fm.match(/="([^"]+)"/)![1]; rows = all.filter(([, f]) => String(f[DEDUP] ?? '').startsWith(p)); }
      else if (fm.startsWith("AND({Approval Status}='Approved'")) rows = all.filter(([, f]) => f[DF.approval] === 'Approved' && (f[DF.publishing] ?? 'Draft') === 'Draft' && f[DF.scheduledAt] && !f[DF.externalId] && /^(Instagram|YouTube)$/.test(String(f[DF.platform])));
      else rows = [];
      res.end(JSON.stringify({ records: rows.map(([id, fields]) => ({ id, fields })) }));
    });
  });
  await new Promise<void>((r) => air.listen(0, '127.0.0.1', () => r()));
  airUrl = `http://127.0.0.1:${(air.address() as AddressInfo).port}`;
});
after(async () => { if (skip) return; air.close(); await db.end(); });

function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', CONTENT_ENGINE: 'on', AIRTABLE_API_KEY: 'k', AIRTABLE_BASE_URL: airUrl, OPENAI_API_KEY: 'sk-test',
    OPENAI_BASE_URL: 'https://openai.test', OPUSCLIP_API_KEY: 'ok', OPUSCLIP_API_URL: 'https://opus.test', N8N_API_KEY: 'n8nkey', N8N_BASE_URL: 'https://n8n.test' } as NodeJS.ProcessEnv) };
}
async function ctxFor(kind: string, recordId: string) {
  await db.query(`DELETE FROM jobs WHERE kind=$1 AND record_id=$2`, [kind, recordId]);
  const job = (await db.query(`INSERT INTO jobs (kind, record_id, input, dry_run, status, attempts, max_attempts) VALUES ($1,$2,'{}',false,'running',1,1) RETURNING *`, [kind, recordId])).rows[0] as Job;
  return new JobContext(db, cfg(), job);
}
function fakeNet(o: { drafts?: unknown; n8nActive?: boolean; opus?: (body: any) => Response } = {}) {
  const ai: any[] = []; const opus: any[] = [];
  const real = globalThis.fetch;
  const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
  globalThis.fetch = (async (u: any, init?: any) => {
    const s = String(u);
    if (s.startsWith('https://openai.test')) { ai.push(JSON.parse(String(init.body))); return ok({ output_text: JSON.stringify(o.drafts) }); }
    if (s.startsWith('https://n8n.test')) return ok({ id: 'x', active: o.n8nActive ?? false });
    if (s.startsWith('https://opus.test/api/social-accounts')) return ok({ data: [{ postAccountId: ACCOUNTS['Alex Woung'].Instagram, subAccountId: 'SUB' }, { postAccountId: ACCOUNTS['Alex Woung'].YouTube }] });
    if (s.startsWith('https://opus.test/api/publish-schedules')) { const b = JSON.parse(String(init.body)); opus.push(b); return o.opus ? o.opus(b) : ok({ data: { scheduleId: `S-${b.clipId}` } }); }
    return real(u, init);
  }) as typeof fetch;
  return { ai, opus, restore: () => { globalThis.fetch = real; } };
}

test('content.distribution: drafts from the approved clips and the transcript, once; a second run adds nothing', { skip }, async () => {
  created = [];
  tables = {
    [CONTENT]: { [VID]: { [CF.title]: 'My Video', [CF.channel]: 'Alex Woung', [CF.transcript]: 'the full transcript', [XF.clips]: [C1, C2], [XF.distributionChannels]: ['Instagram', 'LinkedIn'], [JF.requestedClipCount]: 2, [JF.minimumClipScore]: 80 } },
    [CLIPS]: {
      [C1]: { [KL.name]: 'One', [KL.status]: 'Approved', [KL.score]: 92, [KL.parent]: [VID], [KL.opusId]: 'PABC.c1', [RF.snapshot]: snap('Approved', 2) },
      [C2]: { [KL.name]: 'Two', [KL.status]: 'Needs Review', [KL.score]: 99, [KL.parent]: [VID], [KL.opusId]: 'PABC.c2', [KL.media]: 'https://x/c2' },
    },
    [DISTRIBUTION]: {},
  };
  const net = fakeNet({ drafts: { drafts: [{ clipRecordId: C1, platform: 'Instagram', outputType: 'Reel', title: 'Reel', body: 'reel copy', mediaUrl: '' }, { clipRecordId: '', platform: 'LinkedIn', outputType: 'Value Post', title: 'LI', body: 'li copy', mediaUrl: '' }] } });
  try {
    const out = await contentDistributionStage(await ctxFor('content.distribution', VID));
    assert.equal(out.created, 2);
    const ctx = JSON.parse(net.ai[0].input.slice(net.ai[0].input.lastIndexOf('CONTENT CONTEXT:\n') + 17));
    assert.deepEqual(ctx.clips.map((c: any) => c.recordId), [C1], 'only the approved clip');
    assert.equal(ctx.clips[0].transcript, 'clip words', 'the reviewed copy\'s transcript');
    assert.equal(net.ai[0].model, 'gpt-5.6');
    assert.equal(created[0][DF.media], 'https://signed-ext.cdn.opus.pro/a/PABC/c.c1/v.mp4');
    assert.equal(tables[CONTENT][VID][XF.distributionStatus], 'Drafts Ready');
    const again = await contentDistributionStage(await ctxFor('content.distribution', VID));
    assert.equal(again.created, 0);
    assert.equal(created.length, 2);
    // No transcript: the failure is written on the video (n8n wrote nothing).
    tables[CONTENT][VID][CF.transcript] = '';
    await assert.rejects(contentDistributionStage(await ctxFor('content.distribution', VID)), /transcript is required/);
    assert.match(String(tables[CONTENT][VID][XF.error]), /^Generate posts failed: The actual parent video transcript/);
  } finally { net.restore(); }
});

test('content.schedule: refused while n8n\'s scheduler is on; then each post is claimed, sent once, marked Scheduled', { skip }, async () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const D1 = 'recDRAFT000000001', D2 = 'recDRAFT000000002', D3 = 'recDRAFT000000003';
  tables = {
    [CLIPS]: { [C1]: { [KL.opusId]: 'PABC.c1', [KL.parent]: [VID], [KL.status]: 'Approved', [RF.snapshot]: snap('Approved', 2) } },
    [DISTRIBUTION]: {
      [D1]: { [DF.platform]: 'Instagram', [DF.channel]: 'Alex Woung', [DF.clip]: [C1], [DF.title]: 'T', [DF.body]: 'B', [DF.approval]: 'Approved', [DF.publishing]: 'Draft', [DF.scheduledAt]: future },
      [D2]: { [DF.platform]: 'YouTube', [DF.channel]: 'Alex Woung Raw', [DF.clip]: [C1], [DF.title]: 'T', [DF.body]: 'B', [DF.approval]: 'Approved', [DF.publishing]: 'Draft', [DF.scheduledAt]: future },
      [D3]: { [DF.platform]: 'YouTube', [DF.channel]: 'Alex Woung', [DF.clip]: [C1], [DF.title]: 'T', [DF.body]: 'B', [DF.approval]: 'Approved', [DF.publishing]: 'Draft', [DF.scheduledAt]: future },
    },
  };
  let net = fakeNet({ n8nActive: true });
  try { await assert.rejects(contentScheduleStage(await ctxFor('content.schedule', 'opusclip')), /still on/); assert.equal(net.opus.length, 0); } finally { net.restore(); }
  let n = 0;
  net = fakeNet({ opus: (b) => (++n === 2 ? new Response('gateway', { status: 504 }) : new Response(JSON.stringify({ data: { scheduleId: `S-${b.postAccountId}` } }), { status: 200 })) });
  try {
    const out = await contentScheduleStage(await ctxFor('content.schedule', 'opusclip'));
    const d = tables[DISTRIBUTION];
    assert.equal(d[D1][DF.publishing], 'Scheduled');
    assert.equal(d[D1][DF.externalId], `S-${ACCOUNTS['Alex Woung'].Instagram}`);
    assert.equal(net.opus[0].clipId, 'c1', 'the reviewed copy is posted');
    assert.equal(d[D2][DF.approval], 'Needs Review', 'the Raw YouTube account is not connected: back to Alex, nothing sent');
    assert.match(String(d[D2][DF.lastError]), /not connected/);
    assert.equal(d[D3][DF.publishing], 'Publishing', 'an unclear answer stays Publishing (never reset to Draft, never sent twice)');
    assert.match(String(d[D3][DF.lastError]), /did not confirm/);
    assert.equal(out.scheduled, 1);
    const sent = net.opus.length;
    await contentScheduleStage(await ctxFor('content.schedule', 'opusclip'));
    assert.equal(net.opus.length, sent, 'a second run sends nothing again');
  } finally { net.restore(); }
});
