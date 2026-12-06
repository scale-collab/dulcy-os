// 2026-12-06 (Alex: two Hair copy cards were open at once): a new copy card closes the older unanswered one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retireOpenCopyCard } from '../src/agents/campaignPlan.js';

const DF_STATUS = 'fldtrMYNj5kHZgtf2', DF_DECIDED_AT = 'fldsYKJsYSN2LfAd7', DF_RESULT = 'fldieK9oRM5evXAkF';
const REC = 'recVuZ1do33ZicoTk';
function fakeAt(fields: Record<string, unknown> | null) {
  const updates: { rec: string; f: Record<string, unknown> }[] = [];
  return { updates, at: { get: async () => (fields ? { id: REC, fields } : null), update: async (_t: string, rec: string, f: Record<string, unknown>) => { updates.push({ rec, f }); return { id: rec, fields: f }; } } as any };
}

test('copy card: an older unanswered card (New/Waiting) closes as Done "Replaced by copy round N"; nothing sent', async () => {
  for (const status of ['New', 'Waiting']) {
    const f = fakeAt({ [DF_STATUS]: status });
    assert.equal(await retireOpenCopyCard(f.at, REC, 7), true);
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].f[DF_STATUS], 'Done');
    assert.equal(f.updates[0].f[DF_RESULT], 'Replaced by copy round 7. Nothing sent.');
  }
});

test('copy card: a decided card (Approved, Rejected, or with a decided time) and no card are left alone; errors never block', async () => {
  for (const fields of [{ [DF_STATUS]: 'Approved' }, { [DF_STATUS]: 'Rejected' }, { [DF_STATUS]: 'Waiting', [DF_DECIDED_AT]: '2026-12-06T17:45:00Z' }, null]) {
    const f = fakeAt(fields);
    assert.equal(await retireOpenCopyCard(f.at, REC, 7), false);
    assert.equal(f.updates.length, 0);
  }
  assert.equal(await retireOpenCopyCard(fakeAt({ [DF_STATUS]: 'New' }).at, null, 7), false);
  const broken = { get: async () => { throw new Error('airtable down'); }, update: async () => { throw new Error('x'); } } as any;
  assert.equal(await retireOpenCopyCard(broken, REC, 7), false);
});
