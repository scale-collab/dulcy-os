// HQ Campaigns, the old Campaign Center's columns (Alex 2026-11-29: "our old Campaign Center looked so
// nice"): every rate cell and its Good / Bad pill. The bands are the old interface's own
// (airtable/custom-elements/campaign-center/source.tsx kpiPresentation); the rates are the Campaigns
// table's own formulas. Pure functions only: no service is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KPI_EDGES, campaignKpis, kpiRating, type KpiInput } from '../src/hq/campaignKpi.js';
import { KF, buildRows, type CampaignsSource } from '../src/hq/campaigns.js';

test('kpi: the bands are the old Campaign Center interface\'s, edge by edge', () => {
  // Reply rate: < 1 Bad, < 2 Not ideal, < 3 Average, < 5 Ideal, 5+ Good.
  assert.deepEqual([0, 0.99, 1, 1.99, 2, 2.99, 3, 4.99, 5, 12].map((r) => kpiRating(r, 'reply')),
    ['Bad', 'Bad', 'Not ideal', 'Not ideal', 'Average', 'Average', 'Ideal', 'Ideal', 'Good', 'Good']);
  // Interested (of replies): < 5 Bad, < 10 Not ideal, < 15 Average, < 20 Ideal, 20+ Good.
  assert.deepEqual([4.9, 5, 9.9, 10, 14.9, 15, 19.9, 20].map((r) => kpiRating(r, 'interested')),
    ['Bad', 'Not ideal', 'Not ideal', 'Average', 'Average', 'Ideal', 'Ideal', 'Good']);
  // Meetings (of interested): < 10 Bad, < 20 Not ideal, < 30 Average, < 40 Ideal, 40+ Good.
  assert.deepEqual([9.9, 10, 19.9, 20, 29.9, 30, 39.9, 40, 100].map((r) => kpiRating(r, 'meeting')),
    ['Bad', 'Not ideal', 'Not ideal', 'Average', 'Average', 'Ideal', 'Ideal', 'Good', 'Good']);
  // Bounce: lower is better. < 1 Good, < 2 Ideal, < 3 Average, < 4 Not ideal, 4+ Bad (RULES: over 4% = pause).
  assert.deepEqual([0, 0.99, 1, 1.99, 2, 2.99, 3, 3.99, 4, 9].map((r) => kpiRating(r, 'bounce')),
    ['Good', 'Good', 'Ideal', 'Ideal', 'Average', 'Average', 'Not ideal', 'Not ideal', 'Bad', 'Bad']);
  assert.equal(kpiRating(null, 'reply'), null, 'no rate = no pill');
  assert.equal(kpiRating(Number.NaN, 'bounce'), null);
});

test('kpi: the edges match the interface source in the repo (no made-up numbers)', () => {
  const src = readFileSync(new URL('../../../airtable/custom-elements/campaign-center/source.tsx', import.meta.url), 'utf8');
  const line = (kind: string) => src.split('\n').find((l) => l.includes(`if (kind === '${kind}') kpiScore`)) ?? '';
  const edges = (kind: string) => [...line(kind).matchAll(/rateValue < (\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  for (const kind of ['reply', 'interested', 'bounce', 'meeting'] as const) assert.deepEqual(edges(kind), KPI_EDGES[kind], kind);
  assert.match(src, /const labels = \['Bad', 'Not ideal', 'Average', 'Ideal', 'Good'\]/);
});

const base: KpiInput = { sent: 0, contacted: 0, replies: 0, interested: 0, booked: 0, bounced: null, replyRate: null, bounceRate: null, interestedRate: null, meetingRate: null };

test('kpi: Airtable\'s own rate is used; else the same formula; unknown (no base) = no rate and no pill', () => {
  // Alex's screenshot row: 263 replies (8.06%) of 3,263 contacted.
  const k = campaignKpis({ ...base, sent: 4144, contacted: 3263, replies: 263, interested: 8, booked: 1, bounced: 41, replyRate: 8.06, bounceRate: 1.26, interestedRate: 3.04, meetingRate: 12.5 });
  assert.deepEqual(k.replies, { count: 263, rate: 8.06, rating: 'Good' });
  assert.deepEqual(k.bounces, { count: 41, rate: 1.26, rating: 'Ideal' });
  assert.deepEqual(k.interested, { count: 8, rate: 3.04, rating: 'Bad' });
  assert.deepEqual(k.meetings, { count: 1, rate: 12.5, rating: 'Not ideal' });
  assert.equal(k.perPositive, 518, '4,144 sent ÷ 8 interested');
  assert.equal(k.perMeeting, 4144, '"1 / 4,144"');

  // Empty rate fields: worked out the Airtable way (count ÷ base × 100, 2 decimals).
  const w = campaignKpis({ ...base, sent: 2000, contacted: 1900, replies: 61, interested: 14, booked: 4, bounced: 30 });
  assert.deepEqual([w.replies.rate, w.bounces.rate, w.interested.rate, w.meetings.rate], [3.21, 1.58, 22.95, 28.57]);
  assert.deepEqual([w.replies.rating, w.bounces.rating, w.interested.rating, w.meetings.rating], ['Ideal', 'Ideal', 'Good', 'Average']);

  // Nothing sent yet: Airtable writes 0% (which would read "Bad"); here it is unknown.
  const z = campaignKpis({ ...base, replyRate: 0, bounceRate: 0, interestedRate: 0, meetingRate: 0 });
  for (const c of [z.replies, z.bounces, z.interested, z.meetings]) assert.deepEqual([c.rate, c.rating], [null, null]);
  assert.deepEqual([z.perPositive, z.perMeeting], [null, null], '"—" when there is no interested reply or meeting');
  // Replies but no interested yet: interested 0% is real (Bad); meetings have no base (unknown).
  const r = campaignKpis({ ...base, sent: 500, contacted: 480, replies: 6 });
  assert.deepEqual([r.interested.rate, r.interested.rating, r.meetings.rate, r.meetings.rating, r.perPositive], [0, 'Bad', null, null, null]);
  // An empty Bounced count stays unknown ("—") even when the rate is known.
  assert.deepEqual(campaignKpis({ ...base, contacted: 100, bounceRate: 2 }).bounces, { count: null, rate: 2, rating: 'Average' });
});

test('kpi: every campaign row carries the Bounced count and its rate cells, read from the Campaigns fields', () => {
  const src: CampaignsSource = {
    ws: [{ id: 'recWS000000000001', fields: { Name: 'Acme', Status: 'Active', ID: 7 } }], lists: [], plans: [], changes: new Map(), readAt: '',
    campaigns: [
      { id: 'recC00000000000001', fields: { [KF.name]: 'Acme - Roofers', [KF.status]: 'Active', [KF.stage]: 'Live', [KF.client]: ['recWS000000000001'], [KF.progress]: 0.4,
        [KF.sent]: 4144, [KF.contacted]: 3263, [KF.replies]: 263, [KF.interested]: 8, [KF.booked]: 1, [KF.bounced]: 41,
        [KF.replyRate]: 8.06, [KF.bouncedPct]: 1.26, [KF.interestedRate]: 3.04, [KF.meetingRate]: 12.5 } },
      { id: 'recC00000000000002', fields: { [KF.name]: 'Acme - Draft', [KF.status]: 'Draft', [KF.stage]: 'Strategy Draft', [KF.client]: ['recWS000000000001'] } },
    ],
  };
  const [live, draft] = buildRows(src, Date.parse('2026-11-29T15:00:00Z'));
  assert.equal(live.bounced, 41);
  assert.deepEqual([live.kpi.replies.rating, live.kpi.bounces.rating, live.kpi.interested.rating, live.kpi.meetings.rating], ['Good', 'Ideal', 'Bad', 'Not ideal']);
  assert.deepEqual([live.kpi.perPositive, live.kpi.perMeeting], [518, 4144]);
  assert.equal(draft.bounced, null, 'an empty Bounced field is unknown, not 0');
  assert.deepEqual([draft.kpi.replies.rate, draft.kpi.bounces.rating, draft.kpi.perPositive], [null, null, null]);
});
