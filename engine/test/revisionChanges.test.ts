// Under Alex's notes on a revised card: what the agent changed (Alex 2026-12-04: "under my message after some spacing it
// would be nice to see what changes Atlas made"). A Claude reviser's own "Changed:" line is used as is; otherwise one
// short model call compares the old card with the new one. Fake Airtable and model, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changesFromIssue, revisionChanges, type ReviseAsk } from '../src/hq/cardRevise.js';
import { DF } from '../src/decisions/fields.js';

const rec = (fields: Record<string, unknown>) => ({ id: 'recNew00000000000', createdTime: '2026-12-04T17:00:00.000Z', fields });
const atWith = (fields: Record<string, unknown> | null) => ({ get: async () => (fields ? rec(fields) : null) }) as any;
const snap = { title: 'Approve copy + list: [TMC] US Private-Pay', agent: 'Atlas', client: 'The Marketing Cartel', pile: 'campaigns', issue: 'Copy ready', checked: '', fix: 'Email 1: … Email 2: … Email 3: …', details: '', action: '', created: '' } as any;

test('the Changed / Can\'t do lines a reviser wrote are used as they are', () => {
  assert.equal(changesFromIssue('Changed: leads 100 → 500\nCan\'t do: a campaign (list only)\nUS plumbers'), 'Changed: leads 100 → 500\nCan\'t do: a campaign (list only)');
  assert.equal(changesFromIssue('No change lines here'), '');
});

test('a card without them: the model compares before and after, short lines', async () => {
  const seen: string[] = [];
  const ask = (async (_s: unknown, _sys: string, user: string) => { seen.push(user); return { changes: ['- Email 2: added the dentist Google-ads example', 'Email 3: rehab center proof (31 → 46)'] }; }) as ReviseAsk;
  const out = await revisionChanges({ at: atWith({ [DF.title]: snap.title, [DF.issue]: 'Copy ready (revised)', [DF.fix]: 'Email 1 … Email 2 dentists … Email 3 rehab 31 → 46' }), cfg: {} as any, ask }, { card: snap, notes: 'add the dentist example; rehab proof in email 3' }, 'recNew00000000000');
  assert.equal(out, 'Email 2: added the dentist Google-ads example\nEmail 3: rehab center proof (31 → 46)');
  assert.match(seen[0], /Owner's notes:\nadd the dentist example/);
  assert.match(seen[0], /BEFORE:[\s\S]*AFTER:/);
});

test('nothing to compare or no model: empty (the card just shows the notes)', async () => {
  const ask = (async () => { throw new Error('not called'); }) as unknown as ReviseAsk;
  assert.equal(await revisionChanges({ at: atWith({ [DF.title]: 'x', [DF.issue]: 'y' }), cfg: {} as any, ask }, { card: null, notes: 'n' }, 'recNew00000000000'), '');
  assert.equal(await revisionChanges({ at: atWith({ [DF.title]: 'x', [DF.issue]: 'y' }), cfg: {} as any, ask: null }, { card: snap, notes: 'n' }, 'recNew00000000000'), '');
  assert.equal(await revisionChanges({ at: atWith(null), cfg: {} as any, ask }, { card: snap, notes: 'n' }, 'recNew00000000000'), '');
});
