// Atlas's daily client report (Alex 2026-12-10): client by client, live campaigns only, full volume yes/no,
// how each campaign is doing, what is being built (list done? copy done?), and where to focus first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLine, buildState, nameParts, reportClients, statsLine, clientBlock, clientBlocks, clientReportData, shortName, writeClientReport } from '../src/agents/atlasDaily.js';
import { containerIds, failNote, sendingLive, type CampaignRow, type Step } from '../src/hq/campaigns.js';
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
  assert.equal(shortName('[GLOBALMEDIAGROUP LTD] Consumer Technology - $10M+, US/UK, DiscoLike (Direct Offer: Product Demo A/B)'), 'Consumer Technology · Direct Offer: Product Demo A/B');
  assert.equal(shortName('US Fine Jewelry Brands excl. FL/GA, 14K/18K Gold + Precious Stones - Direct Emails'), 'US Fine Jewelry Brands excl. FL/GA (Direct)');
  assert.equal(shortName('Agency Vista + GoodFirms — Existing Contacts — November 2026'), 'Agency Vista + GoodFirms');
  assert.deepEqual(buildState([step('list', 'done'), step('copy', 'now', 'client review'), step('review', 'todo')]), { kind: 'building', where: 'copy: client review' });
  assert.deepEqual(buildState([step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'now', 'Build Ready')]), { kind: 'ready', where: 'Build Ready' });
  assert.equal(buildState([step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'bad', 'build failed')]).kind, 'failed');
  assert.equal(buildLine([step('list', 'done'), step('copy', 'now', 'client review'), step('review', 'todo')]), 'List ✓ · Copy: client review · Client OK: not started');
});

test('the report: "Do first" with number emojis, red clients first, live campaigns of lost clients flagged', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', client: 'Acme' }),
    row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6, skipBouncePause: true }),
    row({ id: 'tw', name: 'TW Food', client: 'Twenty West Media', clientActive: false }),
  ];
  const { blocks, extra } = clientBlocks(rows, ['Acme', 'Dulcy']);
  const text = writeClientReport(blocks, new Date('2026-12-10T13:00:00Z'), extra);
  const lines = text.split('\n');
  assert.equal(lines[0], '*Atlas: client report, Thursday, Dec 10*');
  assert.equal(lines[2], '*Do first*');
  assert.equal(lines[3], "1️⃣ Dulcy: Check Robotics: 6% bounce and Skip Bounce Pause is on, so it won't pause itself");
  assert.ok(lines.indexOf('*🔴 Dulcy*') < lines.findIndex((l) => l.endsWith(' Acme*')), 'red first');
  assert.ok(lines.includes('• TW Food is still sending for Twenty West (client marked inactive)'));
  assert.doesNotMatch(text, /…/, 'no cut-off names');
});

const NOW = Date.parse('2026-12-10T13:00:00Z');
const RECENT = '2026-12-09T12:00:00Z';
test('round 6: capacity first, only Alex\'s actions in Do first, what is being worked on (fresh only), plain numbers', () => {
  const done = [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'now', 'Build Ready')];
  const rows = [
    row({ id: 'a', name: 'Dentists, US', bounce: 5.1, skipBouncePause: true }),
    row({ id: 'b', name: 'Lawyers - $1M+', sent: 3000, interested: 10, started: '2026-12-08' }),
    row({ id: 'c', name: 'Old list', progress: 0.96, interested: 9, booked: 3 }),
    row({ id: 'd', name: 'Roofers', group: 'building', lastChange: RECENT, steps: [step('list', 'done'), step('copy', 'now', 'Scribe writing')] }),
    row({ id: 'e', name: 'Plumbers', group: 'building', lastChange: RECENT, steps: done }),
    row({ id: 'f', name: 'Plumbers', group: 'building', lastChange: RECENT, steps: done }),
    row({ id: 'g', name: 'Old idea', group: 'building', lastChange: '2026-11-14T00:00:00Z', steps: done }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('a', 'look'), how('b', 'well')]), undefined, { total: 1500, used: 1500, free: 0, ready: 0 }, NOW);
  assert.deepEqual(b.view.capacity, { ok: true, text: 'Sending 1,500 of 1,500 a day (100%)', why: '', due: '' });
  assert.equal(b.focus, "Check Dentists: 5.1% bounce and Skip Bounce Pause is on, so it won't pause itself");
  assert.equal(b.light, '🔴');
  assert.deepEqual(b.view.live.map((x) => [x.name, x.tag]), [['Dentists', 'No auto-pause'], ['Lawyers', 'Launched 12/8'], ['Old list', 'Finishing']].sort((x, y) => (x[0] === 'Dentists' ? -1 : y[0] === 'Dentists' ? 1 : 0)) as any);
  assert.equal(b.view.live.find((x) => x.name === 'Lawyers')!.detail, '1 booked (10%) · 10 interested (50%) · 20 replies · 0 contacted · 3,000 sent', 'plain numbers, no notes');
  assert.deepEqual(b.view.next.map((x) => [x.tag, x.name, x.n]), [['Ready', 'Plumbers', 2], ['Being built', 'Roofers', 1]]);
  assert.ok(!JSON.stringify(b.view).includes('Old idea'), 'nothing untouched for 7+ days');

  // Not full: an approved campaign is Alex's to launch; nothing built = plan one; the client's own OK is not his.
  const half = clientBlock('Acme', [row({ id: 'b', name: 'Lawyers' }), row({ id: 'e', name: 'Plumbers', group: 'building', lastChange: RECENT, steps: done })], new Map([how('b', 'pace')]), undefined, { total: 1500, used: 750, free: 750, ready: 0 }, NOW);
  assert.equal(half.focus, 'Launch Plumbers: approved, sending 750 of 1,500 a day (50%)');
  assert.match(half.view.capacity!.why, /^750 a day sits on free inboxes; Plumbers is approved and ready to launch$/);
  const none = clientBlock('Acme', [row({ id: 'b', name: 'Lawyers' })], new Map([how('b', 'pace')]), undefined, { total: 1500, used: 750, free: 750, ready: 0 }, NOW);
  assert.equal(none.focus, 'Plan the next campaign: sending 750 of 1,500 a day (50%), nothing is being built');
  const client = clientBlock('Dulcy Free', [row({ id: 'x', name: 'ChopShop (Free Sample Edit)', group: 'building', lastChange: RECENT, steps: [step('list', 'done'), step('copy', 'done'), step('review', 'now', 'sent to client')] })], new Map(), undefined, undefined, NOW);
  assert.equal(client.focus, '', 'waiting on the client is not a to-do');
  assert.deepEqual([client.view.next[0].tag, client.view.next[0].n], ['With client', 1]);
});

// Round 7 (Alex 2026-12-10): MJJ said "not at full capacity" while sending 1,290 of 1,290 (100%) at 25% sent. "Launch
// next by" gave each campaign all the client's inboxes; they are shared, so it said "now" a day after launch.
test('round 7: 90%+ in use is full; the next campaign is due at 60% sent, not on the unshared-inbox forecast; Dulcy never "not full"', () => {
  const early = row({ id: 'm', name: 'Wholesale Repair', progress: 0.25, totalLeads: 1849, contacted: 1035, launchBy: { date: '2026-12-10', now: true, unknown: '' } } as any);
  const b = clientBlock('MJJ Brilliant', [early], new Map([how('m', 'well')]), undefined, { total: 1290, used: 1290, free: 0, ready: 0 }, NOW);
  assert.deepEqual([b.view.capacity!.ok, b.view.capacity!.why, b.view.capacity!.due, b.focus], [true, '', '', '']);
  const at60 = clientBlock('MJJ Brilliant', [{ ...early, progress: 0.62 }], new Map([how('m', 'well')]), undefined, { total: 1290, used: 1290, free: 0, ready: 0 }, NOW);
  assert.equal(at60.view.capacity!.ok, true);
  assert.equal(at60.focus, 'Plan the next campaign: Wholesale Repair is 62% sent, nothing is being built');
  assert.equal(clientBlock('Acme', [early], new Map(), undefined, { total: 1000, used: 920, free: 80, ready: 0 }, NOW).view.capacity!.ok, true, '92% = full');
  const dulcy = clientBlock('Dulcy', [early], new Map(), undefined, { total: 3345, used: 2000, free: 1345, ready: 0 }, NOW);
  assert.deepEqual([dulcy.view.capacity!.ok, dulcy.focus], [true, '']);
});

test('a live campaign with a failed half: one live row, the half under "being worked on", fix it in Do first', () => {
  const why = 'Generic half failed: the copy uses {HERO_PRODUCT} (empty for 196 leads)';
  const ppv = 'US Shopify DTC Brands, $5M-$30M Rev - DiscoLike (Product Page Video)';
  const rows = [
    row({ id: 'live', name: `${ppv} - Direct Emails`, started: '2026-12-09' }),
    row({ id: 'main', name: ppv, group: 'building', lastChange: RECENT, steps: [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'bad', why)] }),
  ];
  const b = clientBlock('Human Marketing', rows, new Map(), undefined, undefined, NOW);
  assert.equal(b.view.live.length, 1);
  assert.deepEqual([b.view.next[0].tag, b.view.next[0].detail], ['Half failed', why]);
  assert.equal(b.focus, `Fix US Shopify DTC Brands · Product Page Video: ${why}`);
});

test('Atlas thinks: about the client, against its OWN usual rate, no agent names', () => {
  const rows = [
    row({ id: 'old1', name: 'Past A', group: 'done', sent: 10000, interested: 10 }),
    row({ id: 'a', name: 'Dentists', bounce: 5.5, sent: 2000, interested: 2, booked: 0 }),
    row({ id: 'b', name: 'Lawyers', sent: 3000, interested: 10, booked: 0 }),
    row({ id: 'c', name: 'Roofers', sent: 2000, interested: 2, booked: 0 }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('b', 'well'), how('c', 'pace')]), 0.002, undefined, NOW);
  const t = b.view.thoughts ?? [];
  assert.match(t[0], /^Better than usual: 1 interested per 500 sent, against this client's usual 1 per 708\.$/);
  assert.equal(t[1], '14 interested but 0 booked: replies are not turning into calls yet.');
  assert.match(t[2], /^Best right now: Lawyers, 1 interested per 300 sent/);
  assert.ok(!/\((Echo|Scout|Scribe)\)|Josh/.test(t.join(' ')), 'no agent names');
  assert.equal(b.view.live.find((x) => x.name === 'Dentists')!.tag, 'Pauses itself');
  assert.ok(!/Dentists/.test(b.focus), 'a campaign that pauses itself is not a to-do');
});

test('every active client is in the report, a client that gave notice too (Twenty West until 12/19)', () => {
  const index = new Map([['w1', { key: 'tw', name: 'Twenty West Media (Internal)', active: true }], ['w2', { key: 'tw', name: 'Twenty West Media (Internal)', active: true }], ['w3', { key: 'd', name: 'Dulcy', active: true }], ['w4', { key: 'x', name: 'Gone', active: false }]]);
  assert.deepEqual(reportClients([], index), ['Twenty West Media (Internal)', 'Dulcy']);
});

test('HQ data keeps the to-do, one card per client, capacity and stats', () => {
  const { blocks, extra } = clientBlocks([row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6, skipBouncePause: true }), row({ id: 'a', name: 'Dentists', client: 'Acme' })], ['Acme', 'Dulcy'], new Map([['Dulcy', { total: 100, used: 100, free: 0, ready: 0 }]]), NOW);
  const d = clientReportData(blocks, extra);
  assert.equal(d.v, 1);
  assert.equal(d.clients[0].client, 'Dulcy');
  assert.equal(d.clients[0].capacity?.text, 'Sending 100 of 100 a day (100%)');
  assert.equal(d.clients[0].stats, '1 booked (25%) · 4 interested (20%) · 20 replies · 0 contacted · 2,000 sent');
  assert.ok(!/[✅❌]/u.test(JSON.stringify(d)), 'colors come from HQ, not emojis');
});
