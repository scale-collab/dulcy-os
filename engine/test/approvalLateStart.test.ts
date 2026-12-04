import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES } from '../src/stages/index.js';

// Alex 2026-12-04: the Dulcy copy approval failed with "job passed its time limit" after waiting in the queue
// behind long jobs; it never started. Alex's approvals read the plan's state first, so they run late instead.
test('approval jobs start late rather than fail when they only waited in the queue', () => {
  for (const k of ['campaign.plan_approved', 'campaign.ladder_approved', 'campaign.contacts_approved', 'campaign.copy_approved']) {
    assert.equal(STAGES[k]?.lateStartOk, true, k);
  }
});
