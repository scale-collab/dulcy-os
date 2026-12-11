import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { moneyTopic, parsePhotoCheck, photoAllowed, photoCheckPrompt } from '../src/hq/storyPhotoCheck.js';
import { cropArea, renderStoryImage } from '../src/hq/storyImage.js';
import { pickChecked, dayType, type Photo, type Sig } from '../src/hq/contentStoryJob.js';

const ans = (j: unknown) => ({ output_text: JSON.stringify(j) });
test('photo check: read, crop kept inside the photo, trading only for money topics (Alex 2026-12-11)', () => {
  assert.match(photoCheckPrompt(), /crop to Alexander/);
  assert.match(photoCheckPrompt(), /stranger .*crop them out/);
  const c = parsePhotoCheck(ans({ kind: 'personal', alex: true, use: true, crop: { x: 0.5, y: 0.1, w: 0.4, h: 0.8 }, quality: 8 }))!;
  assert.deepEqual(c.crop, { x: 0.5, y: 0.1, w: 0.4, h: 0.8 });
  assert.equal(parsePhotoCheck(ans({ kind: 'personal', crop: { x: 0, y: 0, w: 1, h: 1 } }))!.crop, null, 'a whole-photo crop is no crop');
  assert.equal(parsePhotoCheck({ output_text: 'no' }), null);
  assert.equal(parsePhotoCheck(ans({ kind: 'weird' }))!.kind, 'other');
  assert.deepEqual(cropArea({ x: 0.9, y: 0, w: 0.1, h: 1 }, 1000, 800), { left: 650, top: 0, width: 350, height: 800 }, 'at least 35% wide, kept inside');
  assert.deepEqual(cropArea(null, 1000, 800), { left: 0, top: 0, width: 1000, height: 800 });
  const t = parsePhotoCheck(ans({ kind: 'trading', use: true }));
  assert.equal(photoAllowed(t, 'Pre-launch checklist for cold email'), false);
  assert.equal(photoAllowed(t, 'How I finance my money'), true);
  assert.equal(moneyTopic('my NVIDIA trade'), true);
  assert.equal(photoAllowed(parsePhotoCheck(ans({ kind: 'personal', use: false })), 'x'), false);
  assert.equal(photoAllowed(null, 'x'), true, 'a photo not checked may be used');
});

test('day types follow the SOP: Mon credibility ... Sun educational + talking head', () => {
  assert.deepEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-19', '2026-12-20'].map((d) => dayType(d).type),
    ['Credibility', 'Value + lifestyle', 'Educational', 'Mix', 'Credibility + CTA', 'Educational + talking head']);
});

test('pickChecked: skips what is not allowed and look-alikes of used photos; keeps the better angle of two', async () => {
  const ph = (id: string): Photo => ({ id, name: id, url: id, updated: '' });
  const z = Array(64).fill(0), o = Array(64).fill(1);
  const sig: Record<string, Sig | null> = { A: { bits: z, color: [0] }, A2: { bits: z, color: [0] }, B: { bits: o, color: [200] }, C: null, D: null, U: null };
  const q: Record<string, number> = { A: 4, A2: 9 };
  const got = await pickChecked(3, ['A', 'B', 'A2', 'C', 'D'].map(ph), async (p) => sig[p.id], async (p) => ({ kind: 'personal', alex: true, use: p.id !== 'C', crop: null, quality: q[p.id] ?? 5, reason: '' }), (c) => !!c?.use);
  assert.deepEqual(got.map((x) => x.p.id), ['A2', 'B', 'D'], 'A2 (better angle) replaces A; C is not usable');
  const avoid = await pickChecked(1, ['A', 'D'].map(ph), async (p) => sig[p.id], async () => null, () => true, [{ bits: z, color: [0] }]);
  assert.deepEqual(avoid.map((x) => x.p.id), ['D'], 'a look-alike of a photo used nearby is skipped');
  await assert.rejects(pickChecked(2, ['C', 'D'].map(ph), async () => null, async (p) => ({ kind: 'other', alex: false, use: p.id === 'D', crop: null, quality: 5, reason: '' }), (c) => !!c?.use), /found only 1 usable photos/);
});

test('render: a wide photo is shown whole over a blurred fill; a tall one fills; always 1080x1920', async () => {
  const wide = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#3366cc' } }).jpeg().toBuffer();
  const tall = await sharp({ create: { width: 900, height: 1600, channels: 3, background: '#cc6633' } }).jpeg().toBuffer();
  for (const [img, crop] of [[wide, null], [tall, null], [wide, { x: 0.5, y: 0, w: 0.5, h: 1 }]] as const) {
    const m = await sharp(await renderStoryImage(img, 'Quick poll: do you write your own cold emails?', 'Reply YES or NO', crop)).metadata();
    assert.deepEqual([m.width, m.height], [1080, 1920]);
  }
  // The text is white with a black outline: both appear near the top of a wide photo's story.
  const raw = await sharp(await renderStoryImage(wide, 'HELLO THERE', '')).extract({ left: 0, top: 200, width: 1080, height: 500 }).raw().toBuffer();
  let white = 0, black = 0;
  for (let i = 0; i < raw.length; i += 3) { if (raw[i] > 235 && raw[i + 1] > 235 && raw[i + 2] > 235) white++; if (raw[i] < 25 && raw[i + 1] < 25 && raw[i + 2] < 25) black++; }
  assert.ok(white > 2000 && black > 2000, `white ${white}, black ${black}`);
});
