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

// Alex 2026-12-11: "why are you going to use a text to block the entire faces?… it shouldn't be in the same spot for
// every picture". The words go around the picture, never over a face, and move from slide to slide.
test('photo check: face boxes are read; an older check without them is looked at again', async () => {
  const { hasFaces } = await import('../src/hq/storyPhotoCheck.js');
  assert.match(photoCheckPrompt(), /faces: a box around every human face/);
  const c = parsePhotoCheck(ans({ kind: 'personal', use: true, faces: [{ x: 0.3, y: 0.2, w: 0.2, h: 0.25 }, { x: 2, y: -1, w: 0, h: 0 }, 'x'] }))!;
  assert.deepEqual(c.faces, [{ x: 0.3, y: 0.2, w: 0.2, h: 0.25 }], 'bad boxes dropped');
  assert.equal(hasFaces(c), true);
  assert.equal(hasFaces({ kind: 'personal', alex: true, use: true, crop: null, quality: 5, reason: '' }), false);
  assert.equal(hasFaces(parsePhotoCheck(ans({ kind: 'other' }))), true, 'a new check with no faces says so ([])');
});

/** Rows (in the finished image) where the white words are, and the white pixels inside a box. */
async function words(jpeg: Buffer, box?: { x: number; y: number; w: number; h: number }) {
  const raw = await sharp(jpeg).raw().toBuffer();
  const rows: number[] = []; let inBox = 0;
  for (let y = 0; y < 1920; y++) {
    let n = 0;
    for (let x = 0; x < 1080; x++) {
      const i = (y * 1080 + x) * 3;
      if (raw[i] > 240 && raw[i + 1] > 240 && raw[i + 2] > 240) { n++; if (box && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h) inBox++; }
    }
    if (n > 30) rows.push(y);
  }
  return { top: rows[0] ?? -1, bottom: rows.at(-1) ?? -1, inBox };
}

test('render: the words never cover a face, even where the photo is calmest (tall photo)', async () => {
  // A tall photo, plain grey (calm everywhere), a face in the upper middle where frame 1 would like its words.
  const tall = await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#556677' } }).jpeg().toBuffer();
  const face = { x: 0.25, y: 0.15, w: 0.5, h: 0.2 };
  const img = await renderStoryImage(tall, 'Quick question: do your cold emails explain exactly how you help?', 'Reply YES or NO', null, { faces: [face], frame: 1 });
  const w = await words(img, { x: 270, y: 288, w: 540, h: 384 });
  assert.equal(w.inBox, 0, 'no white words on the face');
  const plain = await words(await renderStoryImage(tall, 'Quick question: do your cold emails explain exactly how you help?', 'Reply YES or NO', null, { frame: 1 }));
  assert.ok(plain.top < 672 && plain.bottom > 288, `without the face the words sit where it was (${plain.top}-${plain.bottom})`);
});

test('render: the words are not in the same spot on every slide (frame 1 high, frame 2 low)', async () => {
  const { preferredSpot } = await import('../src/hq/storyImage.js');
  assert.notEqual(preferredSpot(1), preferredSpot(2));
  const wide = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#335577' } }).jpeg().toBuffer();
  const a = await words(await renderStoryImage(wide, 'Most cold email problems start before send.', '', null, { frame: 1 }));
  const b = await words(await renderStoryImage(wide, 'Most cold email problems start before send.', '', null, { frame: 2 }));
  assert.ok(a.bottom < 960 && b.top > 960, `frame 1 words above the middle (${a.top}-${a.bottom}), frame 2 below (${b.top}-${b.bottom})`);
});

test('render: a photo full of faces gets the words beside it, never on it (Alex 2026-12-11: "shouldn\'t ever be over faces")', async () => {
  // A 3:4 group photo whose faces fill it, and long words (the Dec 20 mirror selfie had its words over 4 faces).
  const group = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#bb2211' } }).jpeg().toBuffer();
  const copy = 'It claimed 27K in two days from one client upsell.\n\nBut it never made the system clear.\n\nI still did not know what they would set up.';
  const img = await renderStoryImage(group, copy, '', null, { faces: [{ x: 0.05, y: 0.1, w: 0.9, h: 0.8 }], frame: 3 });
  const raw = await sharp(img).raw().toBuffer();
  const photoRows = new Set<number>(), textRows: number[] = [];
  for (let y = 0; y < 1920; y++) {
    let red = 0, white = 0;
    for (let x = 0; x < 1080; x++) {
      const i = (y * 1080 + x) * 3;
      if (raw[i] > 150 && raw[i + 1] < 90 && raw[i + 2] < 80) red++;
      if (raw[i] > 240 && raw[i + 1] > 240 && raw[i + 2] > 240) white++;
    }
    if (red > 300) photoRows.add(y);
    if (white > 30) textRows.push(y);
  }
  assert.ok(textRows.length > 0 && photoRows.size > 0);
  assert.equal(textRows.filter((y) => photoRows.has(y)).length, 0, 'no line of words crosses the photo');
});

test('render: a sentence is never split by an empty line; "..." build-ups stay apart (Alex 2026-12-11)', async () => {
  const { joinLines } = await import('../src/hq/storyImage.js');
  assert.equal(joinLines('Would you trust AI\n\nto check your campaign data?'), 'Would you trust AI to check your campaign data?');
  assert.equal(joinLines('After six years doing this,\n\nI do not think the subject line\n\nis what makes the email work.\n\nI open every email I get.'), 'After six years doing this, I do not think the subject line is what makes the email work.\n\nI open every email I get.');
  assert.equal(joinLines('I used to finish the copy...\n\nload the list...\n\nthen find problems later\n\nin the reply inbox.'), 'I used to finish the copy...\n\nload the list...\n\nthen find problems later in the reply inbox.');
  assert.equal(joinLines('Our outreach.\n\nOur lead list.'), 'Our outreach.\n\nOur lead list.');
});
