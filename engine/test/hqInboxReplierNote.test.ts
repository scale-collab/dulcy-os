// Old Reply Agent notes in Last Error are not failed sends (Alex 2026-12-07): no "Not sent" tag or tab note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOldReplierNote, inboxNotes } from '../src/hq/inbox.js';

test('old replier notes are told apart from real send failures', () => {
  for (const m of ['Reply held — Answer confidence 58% is below the 92% review threshold.', 'Out of office — no email draft to approve.', 'No sendable draft — human review needed.',
    'Draft-only preview. Client agent sending is not enabled.', 'Reply requires review: Safety quarantine.', 'Historical reply link corrected with approval.'])
    assert.ok(isOldReplierNote(m), m);
  for (const m of ['the To address is our own inbox', 'the prospect wrote again; this needs a reply, not a follow-up', 'the draft is empty', ''])
    assert.ok(!isOldReplierNote(m), m);
  // The tab note counts real failures only (rows carry error = '' for an old note).
  const base = { error: '', pressed: '', prospect: 'P', client: 'C', bookingLink: false } as any;
  assert.equal(inboxNotes('approve', [{ ...base, note: 'Reply held — x' }]).filter((n) => /not sent/.test(n.problem)).length, 0);
  assert.equal(inboxNotes('approve', [{ ...base, error: 'the draft is empty' }]).filter((n) => /not sent/.test(n.problem)).length, 1);
});
