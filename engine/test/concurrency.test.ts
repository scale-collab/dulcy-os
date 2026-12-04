import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerConcurrency } from '../src/worker.js';
import { lmPaced } from '../src/providers/leadmagic.js';

// Alex 2026-12-04: run 5 jobs at once (was 1), with LeadMagic's limit shared by every job.
test('5 jobs at once by default; WORKER_CONCURRENCY sets 1-10', () => {
  assert.equal(workerConcurrency({}), 5);
  assert.equal(workerConcurrency({ WORKER_CONCURRENCY: '3' }), 3);
  assert.equal(workerConcurrency({ WORKER_CONCURRENCY: '50' }), 10);
  assert.equal(workerConcurrency({ WORKER_CONCURRENCY: '0' }), 5);
  assert.equal(workerConcurrency({ WORKER_CONCURRENCY: 'x' }), 5);
});

test('LeadMagic pacing is shared: calls from two jobs on one key are spaced, not doubled', async () => {
  const t0 = Date.now(); const starts: number[] = [];
  const job = async () => { for (let i = 0; i < 3; i++) { await lmPaced('test-key-shared', 20); starts.push(Date.now() - t0); } };
  await Promise.all([job(), job()]); // 6 calls across 2 "jobs" at 20 ms apart = at least 100 ms
  starts.sort((a, b) => a - b);
  assert.ok(starts[5] >= 95, `6 calls took ${starts[5]} ms; they must be spaced ~20 ms apart across both jobs`);
});
