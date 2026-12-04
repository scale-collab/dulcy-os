import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainBody, sentCopyBlock, pastSentCopy } from '../src/agents/planFacts.js';

test('Atlas reads the FULL sent email, not a cut reply quote (Alex 2026-12-04)', async () => {
  const long = 'For eufy, creators showed its robot vacuum as part of their everyday routine at home, and the campaign generated millions of views across TikTok and Instagram in under 90 days.';
  assert.equal(plainBody(`Hi {FIRST_NAME},<br><br>${long.replace('&', '&amp;')}<p>Best</p>`), `Hi {FIRST_NAME},\n${long}\nBest`);
  const block = sentCopyBlock('[GMG] Home A/B', [{ order: 2, email_body: 'Follow up' }, { order: 1, email_subject: 'quick idea', email_body: long }]);
  assert.ok(block.includes(long), 'whole line kept');
  assert.ok(block.indexOf('Step 1') < block.indexOf('Step 2'));
  const bison = { listCampaigns: async () => [{ id: 1, name: 'Old', status: 'draft' }, { id: 2, name: 'Home', status: 'completed', created_at: '2026-11-01' }], getSteps: async (id: number) => (id === 2 ? [{ order: 1, email_body: long }] : []) };
  const all = await pastSentCopy(bison);
  assert.ok(all.includes('## Home') && all.includes('millions of views') && !all.includes('## Old'));
  assert.equal(await pastSentCopy({ listCampaigns: async () => { throw new Error('down'); }, getSteps: async () => [] }), '');
});

test('a quote cut off in a reply is finished from the full sent email (Alex 2026-12-04)', async () => {
  const { completeCutQuotes } = await import('../src/agents/planFacts.js');
  const sent = '## [GMG] Home\nStep 1:\nHi {FIRST_NAME},\nFor eufy, creators showed its robot vacuum as part of their everyday routine at home, and the campaign generated millions of views in 6 weeks.\nWorth a look?';
  const r = completeCutQuotes('Proof: "For eufy, creators showed its robot vacuum as part of their everyday routine at home, and the campaign generated mil…" (quoted in a reply)', sent);
  assert.equal(r.completed, 1);
  assert.ok(r.text.includes('"For eufy, creators showed its robot vacuum as part of their everyday routine at home, and the campaign generated millions of views in 6 weeks."'));
  const msm = completeCutQuotes('"For My Singing Monsters, we paired TikTok creator content with paid medi[a]…"', 'For My Singing Monsters, we paired TikTok creator content with paid media and drove 2.39M views.');
  assert.equal(msm.completed, 1);
  assert.ok(msm.text.includes('2.39M views.'));
  assert.equal(completeCutQuotes('"Something never sent anywhere at all…"', sent).completed, 0);
});

test('sent copy skips drafts and duplicate Direct/Generic copy, newest first', async () => {
  const { pastSentCopy } = await import('../src/agents/planFacts.js');
  const body = [{ order: 1, email_body: 'Same copy for both outputs, long enough.' }];
  const bison = { listCampaigns: async () => [{ id: 5, name: 'A - Direct', status: 'active' }, { id: 6, name: 'A - Generic', status: 'active' }, { id: 7, name: 'New', status: 'draft' }],
    getSteps: async () => body };
  const out = await pastSentCopy(bison);
  assert.equal((out.match(/^## /gm) ?? []).length, 1);
  assert.ok(out.startsWith('## A - Generic'));
});

test('a cut quote is finished from spintax sent copy, and raw spintax in a quote is rendered (Alex 2026-12-04)', async () => {
  const { completeCutQuotes } = await import('../src/agents/planFacts.js');
  const sent = '{Hi|Hello|Hey} {FIRST\\_NAME},\nFor eufy, creators showed its robot vacuum {as part of their everyday routine at home|as part of their daily routine at home|woven into their everyday routine at home}, and the campaign generated millions of views.\nCould you see it?';
  const r = completeCutQuotes('Proof: "For eufy, creators showed its robot vacuum as part of their daily routine at home, and the campaign generated mil…" (cut off)', sent);
  assert.equal(r.completed, 1);
  assert.ok(r.text.includes('"For eufy, creators showed its robot vacuum as part of their daily routine at home, and the campaign generated millions of views."'), r.text);
  const c = completeCutQuotes('Proof: "For the Castore campaign, we combined content from just three creators}, {and the campaign drove hundreds of sales|and that campaign drove hundreds of sales}." (Nov copy)', sent);
  assert.ok(c.text.includes('"For the Castore campaign, we combined content from just three creators, and the campaign drove hundreds of sales."'), c.text);
});

test('stale "cut off" notes are dropped once the proof is the full line', async () => {
  const { hasFullQuote, dropCutNotes } = await import('../src/agents/planFacts.js');
  assert.equal(hasFullQuote('"For eufy, creators showed its robot vacuum at home, and the campaign generated millions of views." (past sent copy)'), true);
  assert.equal(hasFullQuote('"For eufy, creators showed its robot vacuum at home, and the campaign generated mil…"'), false);
  const q = "Which consumer tech brands has Scroll Stop really worked with? The only one I found is eufy, and its result line is cut off ('generated mil…'). No website is on file.";
  assert.equal(dropCutNotes(q), 'Which consumer tech brands has Scroll Stop really worked with? No website is on file.');
  assert.equal(dropCutNotes('Proof is thin: Castore\'s result line is cut-off. MyProtein isn\'t validated.'), "MyProtein isn't validated.");
  assert.equal(dropCutNotes('Nothing to drop here.'), 'Nothing to drop here.');
});
