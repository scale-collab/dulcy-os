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

test('listPage (Postgres copy): one POST page by field ID; the EmailBison key field is refused and stripped', async () => {
  const { BISON_KEY_FIELD } = await import('../src/providers/airtable.js');
  const { PermanentError } = await import('../src/errors.js');
  const seen: { method?: string; url: string; body: any }[] = [];
  const fetchImpl = (async (u: string, init: RequestInit) => {
    seen.push({ method: init.method, url: String(u), body: JSON.parse(String(init.body ?? '{}')) });
    return new Response(JSON.stringify({ records: [{ id: 'recA', createdTime: '2026-12-01T00:00:00.000Z', fields: { fldA: 'x', [BISON_KEY_FIELD]: 'LEAKED' } }], offset: 'itr1/recA' }), { status: 200 });
  }) as unknown as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appPACE0000000004', baseUrl: 'http://127.0.0.1:1', fetchImpl });
  // Refused before any request: by field ID, and in the formula by ID or by name.
  for (const o of [{ fieldIds: ['fldA', BISON_KEY_FIELD] }, { fieldIds: ['fldA'], formula: `{${BISON_KEY_FIELD}}!=''` }, { fieldIds: ['fldA'], formula: `{EmailBison API}!=''` }]) {
    await assert.rejects(at.listPage('tblX', o), (e: unknown) => e instanceof PermanentError && /never read/.test((e as Error).message));
  }
  assert.equal(seen.length, 0);
  const p = await at.listPage('tblX', { fieldIds: ['fldA'], formula: 'TRUE()', offset: 'itr0' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'POST');
  assert.match(seen[0].url, /\/v0\/appPACE0000000004\/tblX\/listRecords$/);
  assert.deepEqual(seen[0].body, { returnFieldsByFieldId: true, pageSize: 100, fields: ['fldA'], filterByFormula: 'TRUE()', offset: 'itr0' });
  assert.deepEqual(p, { records: [{ id: 'recA', createdTime: '2026-12-01T00:00:00.000Z', fields: { fldA: 'x' } }], offset: 'itr1/recA' }, 'key field stripped from an answer that had it');
});
