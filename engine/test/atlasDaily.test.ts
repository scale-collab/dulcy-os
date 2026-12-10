// Atlas's daily client report (Alex 2026-12-10): client by client, live campaigns only, full volume yes/no,
// how each campaign is doing, what is being built (list done? copy done?), and where to focus first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLine, clientBlock, clientBlocks, writeClientReport } from '../src/agents/atlasDaily.js';
import { containerIds, sendingLive, type CampaignRow, type Step } from '../src/hq/campaigns.js';
import type { HowCampaign } from '../src/hq/today.js';

const step = (key: Step['key'], state: Step['state'], note = ''): Step => ({ key, label: key, state, note });
function row(over: Partial<CampaignRow>): CampaignRow {
  return {
    id: 'r', name: 'C', client: 'Acme', clientActive: true, group: 'live', old: false, test: false, progress: 0.3, sent: 2000, bounce: 1,
    interested: 4, booked: 1, replies: 20, planned: false, steps: [], needs: [], kpi: {} as CampaignRow['kpi'], launchBy: { date: '2026-12-20', now: false, unknown: '' },
    ...over,
  } as CampaignRow;
}
const how = (id: string, h: HowCampaign['how'], why = ''): [string, HowCampaign] => [id, { id, how: h, why } as HowCampaign];

test('a main record that sends through its "- Direct" / "- Generic" parts is not counted as a campaign', () => {
  const rows = [
    row({ id: 'main', name: 'Food & Beverage', sent: 0 }),
    row({ id: 'd', name: 'Food & Beverage - Direct Emails' }),
    row({ id: 'g', name: 'Food & Beverage - Generic Emails' }),
    row({ id: 'x', name: 'Robotics', sent: 0 }), // nothing sent yet but no parts: still a campaign
    row({ id: 'lost', name: 'Old client', clientActive: false }),
  ];
  assert.deepEqual([...containerIds(rows)], ['main']);
  assert.deepEqual(sendingLive(rows).map((r) => r.id), ['d', 'g', 'x'], 'no container, no inactive client');
});

test('the list / copy line for a campaign being built', () => {
  assert.equal(buildLine([step('list', 'done'), step('copy', 'now', 'client review'), step('review', 'todo')]), 'List ✓ · Copy: client review · Client OK: not started');
  assert.equal(buildLine([step('list', 'bad', 'too few contacts')]), 'List ✗ too few contacts · Copy ? · Client OK ?');
});

test('a client block: full volume, how each campaign is doing, next up, and the focus', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', bounce: 5.1 }),
    row({ id: 'b', name: 'Lawyers' }),
    row({ id: 'c', name: 'Old list', progress: 0.99, interested: 9, booked: 3 }),
    row({ id: 'd', name: 'Roofers', group: 'building', steps: [step('list', 'done'), step('copy', 'now', 'Scribe writing')] }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('a', 'look', 'low replies'), how('b', 'well', '3 interested per 1,000')]));
  assert.equal(b.light, '🔴');
  assert.match(b.lines[0], /^Live: 2 campaigns sending, 1 finishing \(95%\+, follow-ups only\) · Full volume: Yes \(until about 12\/20/);
  assert.ok(b.lines.includes('🛑 Dentists: bounce 5.1%, over 4%: pause and check'));
  assert.ok(b.lines.includes('✅ Lawyers: 3 interested per 1,000'));
  assert.ok(b.lines.some((l) => l.startsWith('🏁 Finishing: Old list (9 interested, 3 booked)')));
  assert.ok(b.lines.includes('🔨 Next up: Roofers: List ✓ · Copy: Scribe writing · Client OK ?'));
  assert.equal(b.focus, 'Pause and check Dentists (5.1% bounce)');

  const spare = clientBlock('Acme', [row({ id: 'b', name: 'Lawyers', launchBy: { date: '2026-12-08', now: true, unknown: '' } as CampaignRow['launchBy'] })], new Map([how('b', 'pace')]));
  assert.match(spare.lines[0], /Full volume: No: inboxes have spare room since 12\/8 \(Lawyers\); launch the next campaign/);
  assert.equal(spare.light, '🟡');
  const none = clientBlock('Acme', [], new Map());
  assert.match(none.lines[0], /Full volume: No: nothing sending new leads/);
  assert.equal(none.focus, 'No campaign sending and none being built: plan the next one now');
});

test('the report: focus list first, red clients first, live campaigns of lost clients flagged', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', client: 'Acme' }),
    row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6 }),
    row({ id: 'tw', name: 'TW Food', client: 'Twenty West Media', clientActive: false }),
  ];
  const { blocks, extra } = clientBlocks(rows, ['Acme', 'Dulcy']);
  const text = writeClientReport(blocks, new Date('2026-12-10T13:00:00Z'), extra);
  const lines = text.split('\n');
  assert.equal(lines[0], '*Atlas: client report, Thursday, Dec 10*');
  assert.equal(lines[1], '*Focus today:* ');
  assert.equal(lines[2], '1. 🔴 Dulcy: Pause and check Robotics (6% bounce)');
  assert.ok(lines.indexOf('*🔴 Dulcy*') < lines.findIndex((l) => l.endsWith(' Acme*')), 'red first');
  assert.ok(lines.includes('• TW Food is still Active for Twenty West: pause it or mark it Completed'));
  assert.doesNotMatch(text, /TW Food:/, 'lost client gets no block');
});
