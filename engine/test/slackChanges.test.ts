// A client asks for changes in Slack (Alex 2026-12-09): Atlas records it like the portal's Request changes, so the
// 48-hour clock cannot approve the old copy. Fakes only, no live calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickCampaign, slackChangeRequest, waitsOnClient, type ChangeBrain, type ChangeOut, type ChangeWriter, type WaitingCampaign } from '../src/hq/slackChanges.js';

test('waiting on the client: review stages, or approved but not in EmailBison', () => {
  assert.equal(waitsOnClient('Client Review', ''), true);
  assert.equal(waitsOnClient('Changes Requested', ''), true);
  assert.equal(waitsOnClient('Build Ready', 'Spintax Generated'), true, 'auto-approved, not built: still sendable back');
  assert.equal(waitsOnClient('Approved', 'Active'), false, 'already sending: never touched');
  assert.equal(waitsOnClient('Live', ''), false);
  assert.equal(waitsOnClient('Internal Review', ''), false);
});

const A: WaitingCampaign = { rec: 'recAAAAAAAAAAAAA1', name: '[Human Marketing] DTC (Product Page Video)', stage: 'Client Review' };
const B: WaitingCampaign = { rec: 'recBBBBBBBBBBBBB1', name: '[Human Marketing] DTC (AI Search Scorecard)', stage: 'Build Ready' };

test('pickCampaign: exact or contained name; the only one waiting; else not clear', () => {
  assert.equal(pickCampaign([A, B], '[Human Marketing] DTC (AI Search Scorecard)'), B);
  assert.equal(pickCampaign([A, B], 'Product Page Video'), A);
  assert.equal(pickCampaign([A, B], ''), null);
  assert.equal(pickCampaign([A, B], 'DTC'), null, 'matches both: not clear');
  assert.equal(pickCampaign([A], ''), A);
});

function fakes(list: WaitingCampaign[], out: ChangeOut) {
  const recorded: { c: WaitingCampaign; area: string; notes: string; context: string }[] = [];
  let calls = 0;
  const writer: ChangeWriter = { async waiting() { return list; }, async record(c, x) { recorded.push({ c, ...x }); } };
  const brain: ChangeBrain = { async changes() { calls++; return out; } };
  return { writer, brain, recorded, calls: () => calls };
}
const msg = { wsRec: 'recHUMANHUMANHU1', client: 'Human Marketing', who: 'Zack', text: 'Can we change the first email to say "review" instead of "record a video"?', context: '', when: new Date('2026-12-08T15:00:00Z') };

test('a change request on the only waiting campaign is recorded with their words, and Alex is told', async () => {
  const f = fakes([A], { request: true, campaign: '', area: 'Copy', notes: 'Say "review" instead of "record a video" in email 1' });
  const r = await slackChangeRequest(f.writer, f.brain, msg);
  assert.equal(f.recorded.length, 1);
  assert.equal(f.recorded[0].c, A);
  assert.equal(f.recorded[0].area, 'Copy');
  assert.match(f.recorded[0].context, /From Slack: Zack, 2026-12-08 15:00 UTC/);
  assert.match(f.recorded[0].context, /record a video/);
  assert.equal(r?.recorded, A.name);
  assert.match(r!.message, /marked \*\*"\[Human Marketing\] DTC \(Product Page Video\)"\*\* as Changes Requested/);
  assert.match(r!.message, /48-hour auto-approve can't fire/);
});

test('an approved-but-not-built campaign goes back to review (said on the message)', async () => {
  const f = fakes([A, B], { request: true, campaign: 'AI Search Scorecard', area: 'Copy', notes: 'Shorter email 2' });
  const r = await slackChangeRequest(f.writer, f.brain, msg);
  assert.equal(f.recorded[0].c, B);
  assert.match(r!.message, /already Build Ready but not in EmailBison/);
});

test('not clear which campaign: nothing written, Alex is asked', async () => {
  const f = fakes([A, B], { request: true, campaign: '', area: 'Copy', notes: 'Tweak the opener' });
  const r = await slackChangeRequest(f.writer, f.brain, msg);
  assert.equal(f.recorded.length, 0);
  assert.equal(r?.recorded, null);
  assert.match(r!.message, /can't tell which campaign, so I changed nothing/);
});

test('no change request, or nothing waiting: nothing written, nothing said; nothing waiting costs no model call', async () => {
  const f = fakes([A], { request: false, campaign: '', area: 'Copy', notes: '' });
  assert.equal(await slackChangeRequest(f.writer, f.brain, { ...msg, text: 'Looks good, approved!' }), null);
  assert.equal(f.recorded.length, 0);
  const g = fakes([], { request: true, campaign: '', area: 'Copy', notes: 'x' });
  assert.equal(await slackChangeRequest(g.writer, g.brain, msg), null);
  assert.equal(g.calls(), 0);
});
