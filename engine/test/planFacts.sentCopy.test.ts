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
