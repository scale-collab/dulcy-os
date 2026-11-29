// Airtable pacing and 429 waits (2026-11-29: a burst of engine calls got "too many requests" from
// Airtable; Echo's drafts and the campaign pipeline failed after 3 quick retries).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAirtableClient, AIRTABLE_429_WAIT_MS } from '../src/providers/airtable.js';
import { RetryableError } from '../src/errors.js';

const ok = () => new Response(JSON.stringify({ records: [] }), { status: 200 });

test('request starts are spaced per base (minGapMs), so a burst cannot exceed Airtable\'s rate', async () => {
  const starts: number[] = [];
  const fetchImpl = (async () => { starts.push(Date.now()); return ok(); }) as unknown as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appPACE0000000001', fetchImpl, minGapMs: 50 });
  await Promise.all([1, 2, 3, 4].map(() => at.list('tblX', 'TRUE()', ['fldA'])));
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 45, `gap ${starts[i] - starts[i - 1]} ms`);
});

test('a test server (not api.airtable.com) is not paced unless asked', async () => {
  const starts: number[] = [];
  const fetchImpl = (async () => { starts.push(Date.now()); return ok(); }) as unknown as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appPACE0000000002', baseUrl: 'http://127.0.0.1:1', fetchImpl });
  await Promise.all([1, 2, 3].map(() => at.list('tblX', 'TRUE()', ['fldA'])));
  assert.ok(starts[2] - starts[0] < 40);
});

test('429 is a rate limit: RetryableError carrying Airtable\'s 30-second wait; 5xx stays a plain retry', async () => {
  let status = 429;
  const fetchImpl = (async () => new Response('{}', { status })) as unknown as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appPACE0000000003', baseUrl: 'http://127.0.0.1:1', fetchImpl });
  await assert.rejects(at.list('tblX', 'TRUE()', ['fldA']), (e: unknown) => e instanceof RetryableError && e.retryAfterMs === AIRTABLE_429_WAIT_MS && /429/.test(e.message));
  status = 503;
  await assert.rejects(at.list('tblX', 'TRUE()', ['fldA']), (e: unknown) => e instanceof RetryableError && e.retryAfterMs === undefined);
});
