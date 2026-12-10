// Atlas's daily client report (Alex 2026-12-10): client by client, live campaigns only, full volume yes/no,
// how each campaign is doing, what is being built (list done? copy done?), and where to focus first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLine, buildState, clientBlock, clientBlocks, clientReportData, shortName, writeClientReport } from '../src/agents/atlasDaily.js';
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

test('short names and where a campaign being built is', () => {
  assert.equal(shortName('[GLOBALMEDIAGROUP LTD] Consumer Technology - $10M+, US/UK, DiscoLike (Direct Offer: Product Demo A/B)'), 'Consumer Technology');
  assert.equal(shortName('US Fine Jewelry Brands excl. FL/GA, 14K/18K Gold + Precious Stones - Direct Emails'), 'US Fine Jewelry Brands excl. FL/GA (Direct)');
  assert.equal(shortName('Agency Vista + GoodFirms — Existing Contacts — November 2026'), 'Agency Vista + GoodFirms');
  assert.deepEqual(buildState([step('list', 'done'), step('copy', 'now', 'client review'), step('review', 'todo')]), { kind: 'building', where: 'copy: client review' });
  assert.deepEqual(buildState([step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'now', 'Build Ready')]), { kind: 'ready', where: 'Build Ready' });
  assert.equal(buildState([step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'bad', 'build failed')]).kind, 'failed');
  assert.equal(buildLine([step('list', 'done'), step('copy', 'now', 'client review'), step('review', 'todo')]), 'List ✓ · Copy: client review · Client OK: not started');
});

test('a client block: status line, the one thing to do, then one campaign per line in short sections', () => {
  const done = [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'now', 'Build Ready')];
  const rows = [
    row({ id: 'a', name: 'Dentists, US', bounce: 5.1 }),
    row({ id: 'b', name: 'Lawyers - $1M+', sent: 3000, interested: 10 }),
    row({ id: 'c', name: 'Old list', progress: 0.99, interested: 9, booked: 3 }),
    row({ id: 'd', name: 'Roofers', group: 'building', steps: [step('list', 'done'), step('copy', 'now', 'Scribe writing')] }),
    row({ id: 'e', name: 'Plumbers', group: 'building', steps: done }),
    row({ id: 'f', name: 'Plumbers', group: 'building', steps: done }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('a', 'look'), how('b', 'well')]));
  assert.equal(b.light, '🔴');
  assert.equal(b.lines[0], 'Sending: 2 · Finishing: 1 · Full volume: ✅ until about 12/20');
  assert.equal(b.lines[1], '👉 Pause and check Dentists: 5.1% bounce');
  assert.ok(b.lines.includes('• 🛑 Dentists: 5.1% bounce'));
  assert.ok(b.lines.includes('• ✅ Lawyers: 1 interested per 300 sent'));
  assert.ok(b.lines.includes('• 🏁 Old list: finishing, 9 interested, 3 booked'));
  assert.ok(b.lines.includes('_Approved, ready to launch_') && b.lines.includes('• Plumbers (×2)'), 'repeats shown once');
  assert.ok(b.lines.includes('• Roofers: copy: Scribe writing'));

  const idle = clientBlock('Acme', [row({ id: 'e', name: 'Plumbers', group: 'building', steps: done })], new Map());
  assert.equal(idle.focus, 'Launch Plumbers: approved, Build Ready', 'nothing sending + an approved campaign = launch it');
  assert.match(idle.lines[0], /Full volume: ❌ nothing sending new leads/);
  const spare = clientBlock('Acme', [row({ id: 'b', name: 'Lawyers', launchBy: { date: '2026-12-08', now: true, unknown: '' } as CampaignRow['launchBy'] })], new Map([how('b', 'pace')]));
  assert.match(spare.lines[0], /Full volume: ❌ inboxes have spare room since 12\/8/);
  assert.equal(spare.light, '🟡');
  const early = clientBlock('Acme', [1, 2, 3, 4].map((i) => row({ id: `x${i}`, name: `C${i}`, sent: 100 })), new Map([1, 2, 3, 4].map((i) => how(`x${i}`, 'time'))));
  assert.ok(early.lines.includes('• ⏳ 4 too early to judge (under 500 sent each)'));
});

test('the report: "Do first" with number emojis, red clients first, live campaigns of lost clients flagged', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', client: 'Acme' }),
    row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6 }),
    row({ id: 'tw', name: 'TW Food', client: 'Twenty West Media', clientActive: false }),
  ];
  const { blocks, extra } = clientBlocks(rows, ['Acme', 'Dulcy']);
  const text = writeClientReport(blocks, new Date('2026-12-10T13:00:00Z'), extra);
  const lines = text.split('\n');
  assert.equal(lines[0], '*Atlas: client report, Thursday, Dec 10*');
  assert.equal(lines[2], '*Do first*');
  assert.equal(lines[3], '1️⃣ Dulcy: Pause and check Robotics: 6% bounce');
  assert.ok(lines.indexOf('*🔴 Dulcy*') < lines.findIndex((l) => l.endsWith(' Acme*')), 'red first');
  assert.ok(lines.includes('• TW Food is still Active for Twenty West: pause it or mark it Completed'));
  assert.doesNotMatch(text, /…/, 'no cut-off names');
});

test('HQ data for the colored view: to-do, one card per client (red first), a pill tag per campaign', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', client: 'Acme' }),
    row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6 }),
  ];
  const { blocks, extra } = clientBlocks(rows, ['Acme', 'Dulcy']);
  const d = clientReportData(blocks, extra);
  assert.equal(d.v, 1);
  assert.deepEqual(d.todo[0], { client: 'Dulcy', light: 'red', focus: 'Pause and check Robotics: 6% bounce' });
  assert.equal(d.clients[0].client, 'Dulcy');
  assert.deepEqual(d.clients[0].live[0], { tone: 'bad', tag: 'High bounce', name: 'Robotics', detail: '6% bounce', n: 1 });
  assert.equal(typeof d.clients[0].full.text, 'string');
  assert.ok(!/[✅❌]/u.test(JSON.stringify(d)), 'colors come from HQ, not emojis');
});
