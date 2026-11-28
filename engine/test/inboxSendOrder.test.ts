// Code scrub #13 (Alex OK 2026-11-28): the Inbox must check the linked decision BEFORE pressing the
// Emails button (the press starts the send), so a refused decision never leaves a pressed row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actOnThread } from '../src/hq/inbox.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { EMAILS, RA } from '../src/agents/emailsFields.js';

const THREAD = 'recTHREAD00000001', DEC = 'recDECISION000001';
function fakeAt(decisionStatusOnGet: string, agent = 'Echo') {
  const updates: { table: string; id: string }[] = [];
  const at = {
    async get(table: string, id: string) {
      if (table === EMAILS && id === THREAD) return { id, fields: { [RA.state]: 'Needs Approval', [RA.humanAction]: 'None', [RA.draft]: 'Hi' } };
      if (table === DECISIONS && id === DEC) return { id, fields: { [DF.status]: decisionStatusOnGet, [DF.agent]: agent, [DF.action]: 'None', [DF.emailsRecord]: THREAD } };
      return null;
    },
    // linkedDecision lists pending decisions for the thread: a need-input card (not "Approve Reply").
    async list() { return [{ id: DEC, fields: { [DF.emailsRecord]: THREAD, [DF.status]: 'Waiting', [DF.action]: 'None', [DF.agent]: agent } }]; },
    async update(table: string, id: string) { updates.push({ table, id }); return { id, fields: {} }; },
  };
  return { at: at as never, updates };
}

test('Inbox Send: a decision decided meanwhile is refused BEFORE the Emails button is pressed', async () => {
  const { at, updates } = fakeAt('Approved');
  const r = await actOnThread(at, THREAD, 'approve', 'Alex', true);
  assert.equal(r.status, 409);
  assert.equal(updates.filter((u) => u.table === EMAILS).length, 0, 'no Emails press when the decision refuses');
});

test('Inbox Send: an open decision still presses the Emails button and decides', async () => {
  const { at, updates } = fakeAt('Waiting');
  const r = await actOnThread(at, THREAD, 'approve', 'Alex', true);
  assert.equal(r.status, 200);
  assert.ok(updates.some((u) => u.table === EMAILS && u.id === THREAD));
  assert.ok(updates.some((u) => u.table === DECISIONS && u.id === DEC));
});
