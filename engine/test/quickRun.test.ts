// "Do it now" (Alex 2026-12-10): a straightforward ask from Alex runs with no card; anything to review stays a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quickRunProblem, QUICK_MAX_STEPS, type ReadyStep } from '../src/agents/runChange.js';
import { CAMPAIGNS_TABLE, COPY_FIELD_IDS } from '../src/campaign/copyCard.js';

const bison = (path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST', body?: unknown): ReadyStep => ({ system: 'emailbison', teamId: 7, client: 'MJJ', method, path, ...(body !== undefined ? { body } : {}) });
const air = (names: Record<string, string>, op: 'create' | 'update' | 'delete' = 'update', tableId = 'tblX'): ReadyStep =>
  ({ system: 'airtable', op, table: 'Leads', tableId, record_id: 'recAAAAAAAAAAAAAA', fields: Object.fromEntries(Object.keys(names).map((k) => [k, 'x'])), names });

test('plain asks run now: block a domain / email / lead, fix a field, add a Close note', () => {
  assert.equal(quickRunProblem([bison('/api/blacklisted-domains', 'POST', { domain: 'sydneyevan.com' })]), null);
  assert.equal(quickRunProblem([bison('/api/blacklisted-emails', 'POST', { email: 'a@b.com' })]), null);
  assert.equal(quickRunProblem([bison('/api/blacklisted-domains/bulk', 'POST', { domains: ['a.com', 'b.com'] })]), null);
  assert.equal(quickRunProblem([bison('/api/leads/123/blacklist')]), null);
  assert.equal(quickRunProblem([air({ fld1: 'Phone' })]), null);
  assert.equal(quickRunProblem([air({ fld1: 'Notes' }, 'create')]), null);
  assert.equal(quickRunProblem([{ system: 'api', service: 'close', method: 'POST', path: '/activity/note/', body: { note: 'x' } }]), null);
});

test('review work and risky steps stay a card', () => {
  assert.match(quickRunProblem([bison('/api/campaigns/5/pause', 'PATCH')])!, /block-list/);
  assert.match(quickRunProblem([bison('/api/campaigns/5/leads', 'POST')])!, /block-list/);
  assert.match(quickRunProblem([bison('/api/blacklisted-domains/9', 'DELETE')])!, /deletes/);
  assert.match(quickRunProblem([bison('/api/blacklisted-emails/bulk', 'POST', { emails: Array.from({ length: 51 }, (_, i) => `${i}@x.com`) })])!, /more than 50/);
  assert.match(quickRunProblem([air({}, 'delete')])!, /deletes/);
  assert.match(quickRunProblem([air({ fld1: 'Engine Action' })])!, /starts work/);
  assert.match(quickRunProblem([air({ fld1: 'Status' })])!, /starts work/);
  assert.match(quickRunProblem([air({ fld1: 'Campaign Approval Source' })])!, /starts work/);
  assert.match(quickRunProblem([air({ [COPY_FIELD_IDS[0]]: 'Email 1' }, 'update', CAMPAIGNS_TABLE)])!, /copy/);
  assert.match(quickRunProblem([{ system: 'engine', job: 'leadlist.verify', input: {} }])!, /engine job/);
  assert.match(quickRunProblem([{ system: 'googlechat', space: 'Dulcy Outbound', text: 'hi' }])!, /Google Chat/);
  assert.match(quickRunProblem([{ system: 'api', service: 'leadmagic', method: 'POST', path: '/x' }])!, /only Close/);
  assert.match(quickRunProblem([{ system: 'api', service: 'close', method: 'POST', path: '/activity/email/' }])!, /sends/);
  assert.match(quickRunProblem(Array.from({ length: QUICK_MAX_STEPS + 1 }, () => air({ fld1: 'Phone' })))!, /batch/);
});
