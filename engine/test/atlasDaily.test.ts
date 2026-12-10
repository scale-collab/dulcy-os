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

test('a client block: status line, the one thing to do, then one campaign per line in short sections', () => {
  const done = [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'now', 'Build Ready')];
  const rows = [
    row({ id: 'a', name: 'Dentists, US', bounce: 5.1, skipBouncePause: true }),
    row({ id: 'b', name: 'Lawyers - $1M+', sent: 3000, interested: 10 }),
    row({ id: 'c', name: 'Old list', progress: 0.99, interested: 9, booked: 3 }),
    row({ id: 'd', name: 'Roofers', group: 'building', steps: [step('list', 'done'), step('copy', 'now', 'Scribe writing')] }),
    row({ id: 'e', name: 'Plumbers', group: 'building', steps: done }),
    row({ id: 'f', name: 'Plumbers', group: 'building', steps: done }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('a', 'look'), how('b', 'well')]));
  assert.equal(b.light, '🔴');
  assert.equal(b.lines[0], 'Sending: 2 · Finishing: 1 · Full volume: ✅ until about 12/20');
  assert.equal(b.lines[1], "👉 Check Dentists: 5.1% bounce and Skip Bounce Pause is on, so it won't pause itself");
  assert.ok(b.lines.includes("• 🛑 Dentists: 5.1% bounce, Skip Bounce Pause on (won't pause itself)"));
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

test('HQ data for the colored view: to-do, one card per client (red first), a pill tag per campaign', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', client: 'Acme' }),
    row({ id: 'z', name: 'Robotics', client: 'Dulcy', bounce: 6, skipBouncePause: true }),
  ];
  const { blocks, extra } = clientBlocks(rows, ['Acme', 'Dulcy']);
  const d = clientReportData(blocks, extra);
  assert.equal(d.v, 1);
  assert.deepEqual(d.todo[0], { client: 'Dulcy', light: 'red', focus: "Check Robotics: 6% bounce and Skip Bounce Pause is on, so it won't pause itself" });
  assert.equal(d.clients[0].client, 'Dulcy');
  assert.deepEqual(d.clients[0].live[0], { tone: 'bad', tag: 'No auto-pause', name: 'Robotics', detail: '6% bounce, Skip Bounce Pause on · 1 booked (25%) · 4 interested (20%) · 20 replies · 0 contacted · 2,000 sent', n: 1, id: 'z' });
  assert.equal(typeof d.clients[0].full.text, 'string');
  assert.ok(!/[✅❌]/u.test(JSON.stringify(d)), 'colors come from HQ, not emojis');
});

test('names say which campaign; a main record and its failed half are one line with the real reason; full stats', () => {
  assert.deepEqual(nameParts('[Human Marketing] US Shopify DTC Brands, $5M-$30M Rev, 1,000+ Reviews, Active Meta Ads - DiscoLike (Product Page Video) - Direct Emails'),
    { title: 'US Shopify DTC Brands · Product Page Video (Direct)', sub: '$5M-$30M Rev, 1,000+ Reviews, Active Meta Ads, DiscoLike' });
  assert.equal(failNote('Build Campaign\nDirect: campaign 680 built with 1200 leads\nGeneric: Failed: the copy uses {HERO_PRODUCT} (empty for 196 leads); fill or remove those leads'),
    'Generic half failed: the copy uses {HERO_PRODUCT} (empty for 196 leads)');
  assert.equal(statsLine({ booked: 1, interested: 7, replies: 47, contacted: 1000, sent: 10000 }), '1 booked (14%) · 7 interested (15%) · 47 replies (4.7%) · 1,000 contacted · 10,000 sent');
  const why = 'Generic half failed: the copy uses {HERO_PRODUCT} (empty for 196 leads)';
  const bad = [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'bad', why)];
  const ppv = 'US Shopify DTC Brands, $5M-$30M Rev - DiscoLike (Product Page Video)';
  const rows = [
    row({ id: 'live', name: `${ppv} - Direct Emails` }),
    row({ id: 'main', name: ppv, group: 'building', steps: bad }),
    row({ id: 'gen', name: `${ppv} - Generic Emails`, group: 'building', steps: [step('list', 'done'), step('copy', 'done'), step('review', 'done'), step('launch', 'bad', 'build or launch failed')] }),
    row({ id: 'b1', name: 'US Shopify DTC Brands - DiscoLike (AI Search Visibility Audit)', group: 'building', steps: [step('list', 'now', 'Targeting')] }),
    row({ id: 'b2', name: 'US Shopify DTC Brands, Lookalikes - DiscoLike (Four Finished Meta Ads)', group: 'building', steps: [step('list', 'done'), step('copy', 'now', 'internal review')] }),
  ];
  const b = clientBlock('Human Marketing', rows, new Map());
  // Alex 2026-12-10 ("we're launching 2, why are there 8"): its live Direct half and failed Generic half are ONE row, under Live.
  assert.equal(b.view.next.filter((x) => x.tone === 'failed').length, 0, 'not again under Next up');
  assert.equal(b.view.live.length, 1);
  assert.ok(b.view.live[0].detail.startsWith(`${why} · `), 'the failed half reason on the live row');
  assert.equal(b.focus, `Fix US Shopify DTC Brands · Product Page Video: ${why}`);
  assert.deepEqual(b.view.next.filter((x) => x.tone === 'building').map((x) => x.name), ['US Shopify DTC Brands · AI Search Visibility Audit', 'US Shopify DTC Brands · Four Finished Meta Ads']);
});

test('round 3 fixes: lost client out, live main records not "next", failed lists red, finishing over 4% red, offers whole', () => {
  // Twenty West: own workspace Inactive, "(Internal)" still Active → not a client of the report.
  const ws = [
    { id: 'w1', fields: { Name: 'Twenty West Media', Status: 'Inactive' } },
    { id: 'w2', fields: { Name: 'Twenty West Media (Internal)', Status: 'Active' } },
    { id: 'w3', fields: { Name: 'Dulcy', Status: 'Active' } },
  ];
  const idx = new Map([['w1', { key: 'tw', name: 'Twenty West Media', active: true }], ['w2', { key: 'tw', name: 'Twenty West Media', active: true }], ['w3', { key: 'd', name: 'Dulcy', active: true }]]);
  assert.deepEqual(reportClients(ws, idx), ['Dulcy']);

  assert.equal(nameParts('[The Marketing Cartel] US Private-Pay Medical (Plastic Surgeons, Med Spas) - USA, DiscoLike (Free Month: Paid Search Test vs Search Outline)').title,
    'US Private-Pay Medical (Plastic Surgeons, Med Spas) · Free Month: Paid Search Test vs Search Outline', 'commas inside brackets do not split');
  assert.equal(nameParts('[Dulcy Free Campaigns] ChopShop (Billy Allen) - Outdoor, USA, DiscoLike (Lead Magnet - Free Sample Edit, Provisional Pricing)').title,
    'ChopShop (Billy Allen) · Lead Magnet - Free Sample Edit', 'offer up to its comma, never cut mid-word');

  const done3 = [step('list', 'done'), step('copy', 'done'), step('review', 'done')];
  const rows = [
    row({ id: 'p1', name: 'US Jewelry Brands - Fit (Direct Offer) - Direct Emails', progress: 0.99, bounce: 5.2 }),
    row({ id: 'p2', name: 'US Jewelry Brands - Fit (Direct Offer) - Generic Emails', progress: 0.99, bounce: 3 }),
    row({ id: 'main', name: 'US Jewelry Brands - Fit (Direct Offer)', group: 'building', steps: [step('list', 'bad', 'failed at Ready')] }),
    row({ id: 'x', name: 'Watch Brands (Lead Magnet)', group: 'building', steps: [step('list', 'bad', 'failed at Ready')] }),
    row({ id: 'y', name: 'Clock Brands (Lead Magnet)', group: 'building', steps: [...done3, step('launch', 'now', 'Build Ready')] }),
  ];
  const b = clientBlock('MJJ', rows, new Map());
  assert.ok(!b.view.next.some((x) => x.id === 'main'), 'a main record whose parts are live is not a next campaign');
  assert.deepEqual(b.view.next.find((x) => x.id === 'x')?.tag, 'List failed');
  // Direct + Generic halves = one row (Alex: "we aren't running 9"), numbers added up, the worst half's bounce.
  assert.equal(b.view.live.length, 1);
  const hi = b.view.live[0];
  assert.deepEqual([hi.id, hi.tag, hi.name], ['main', 'Pauses itself', 'US Jewelry Brands · Direct Offer']);
  assert.match(hi.detail, /^5\.2% bounce \(Direct half, finishing\) · .* · 4,000 sent$/);
  assert.equal(b.view.finishing, 1);
  assert.equal(b.light, '🔴', 'red for the failed list, not for the bounce');
  assert.doesNotMatch(b.focus, /bounce/, 'a campaign that pauses itself is not a to-do (Alex 2026-12-10)');
  assert.match(b.view.thoughts?.[0] ?? '', /5\.2% bounce and will pause itself/);
  assert.ok(b.view.live.every((x) => !x.sub) && b.view.next.every((x) => !x.sub), 'targeting only when two names read the same');
});

test('Atlas thinks: a bounce that pauses itself is a note, not a to-do; interested with no calls; the best campaign', () => {
  const rows = [
    row({ id: 'a', name: 'Dentists', bounce: 5.5, sent: 2000, interested: 2, booked: 0 }),
    row({ id: 'b', name: 'Lawyers', sent: 3000, interested: 10, booked: 0 }),
    row({ id: 'c', name: 'Roofers', sent: 2000, interested: 2, booked: 0 }),
  ];
  const b = clientBlock('Acme', rows, new Map([how('b', 'well'), how('c', 'pace')]), 0.002);
  assert.equal(b.light, '🟡');
  assert.ok(!/Dentists/.test(b.focus));
  assert.equal(b.view.live[0].tag, 'Pauses itself');
  const t = b.view.thoughts ?? [];
  assert.equal(t.length, 3);
  assert.match(t[0], /^Dentists is at 5\.5% bounce and will pause itself/);
  assert.equal(t[1], "14 interested but 0 booked: check Josh's follow-ups (Echo) and that bookings are logged.");
  assert.match(t[2], /^Best: Lawyers, 1 interested per 300 sent \(agency average 1 per 500\)/);
  assert.ok(b.lines.includes('_Atlas thinks_'));
});

test('drafts nobody started are one line', () => {
  const draft = (id: string, name: string) => row({ id, name, status: 'Draft', group: 'building', steps: [step('list', 'todo')] });
  const b = clientBlock('Human Marketing', [row({ id: 'l', name: 'Live one' }), draft('d1', 'Lookalikes (Product Page Video)'), draft('d2', 'Brands (AI Search Audit)')], new Map());
  assert.equal(b.view.next.length, 1);
  assert.deepEqual([b.view.next[0].tag, b.view.next[0].name, b.view.next[0].detail], ['Draft', '2 drafts, not started', 'Lookalikes · Product Page Video · Brands · AI Search Audit']);
});
