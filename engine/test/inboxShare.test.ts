// Alex 2026-12-02 (RULES.md "List goal = THIS campaign's inbox share, business days only"): the list goal counts only
// the inboxes THIS campaign gets (Atlas's call with its reason; an even split when it gives none), 10 business days
// (14 only when the campaign sends on weekends), and the build picks the same number of inboxes. Live cards said
// "Goal 5,100 = … (218 inboxes x 15/day x 14 days ÷ 3 steps)" for a Dulcy test campaign.
// Also: the expand widens past the filter search (targeting text only, hard filters kept), and the cards say the TAM
// was counted by the filters alone. Pure tests plus fake Airtable reads; no real service is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshSizing, inboxPick, inboxShare, sendCapacity, withPlanShare } from '../src/agents/planFacts.js';
import { BUSINESS_DAYS, WEEKEND_DAYS, campaignInboxes, ladderGoal, sendDays, sendingMath, twoWeekLeads, type SendCapacity } from '../src/leadlist/ladder.js';
import { approval2Goal, marketLine, PlanAsk, Plan, type ListFacts, type PlanT } from '../src/agents/campaignPlan.js';
import { searchLine, stopText, widenedSearchOf } from '../src/leadlist/expandSearch.js';

const S = (o: Partial<SendCapacity> = {}): SendCapacity => ({ campaigns: 3, inboxes: 218, perDay: 15, steps: 3, running: 2, ...o });

test('inbox share: Atlas\'s number with its reason, capped at the healthy inboxes; none = an even split', () => {
  assert.deepEqual(inboxShare({ inboxes: 218, running: 2, asked: 75, askedWhy: 'most inboxes stay on the agency campaigns; this manufacturers test gets 75.' }),
    { share: 75, why: 'Atlas: most inboxes stay on the agency campaigns; this manufacturers test gets 75' });
  assert.deepEqual(inboxShare({ inboxes: 60, running: 0, asked: 100, askedWhy: 'all of them' }), { share: 60, why: 'Atlas: all of them (capped at the 60 healthy inboxes the client has)' });
  assert.deepEqual(inboxShare({ inboxes: 88, running: 3 }), { share: 22, why: 'an even split: 88 inboxes ÷ 4 campaigns (this one and 3 running; Atlas gave no number)' });
  assert.deepEqual(inboxShare({ inboxes: 88, running: 0, asked: 0 }), { share: 88, why: "the client's only running campaign: all 88 inboxes" });
  assert.equal(inboxShare({ inboxes: 0, running: 1, asked: 20 }).share, 0);
});

test('goal = this campaign\'s inboxes x daily x 10 business days ÷ steps (14 only with weekends); the text says the math and Atlas\'s reason', () => {
  const dulcy = withPlanShare(S(), { inboxes_for_campaign: 75, inboxes_why: 'most of the 218 stay on the marketing-agency campaigns; this manufacturers test gets 75' })!;
  const s = { ...dulcy, days: BUSINESS_DAYS, weekends: false };
  assert.equal(twoWeekLeads(s), 3750);
  assert.equal(sendingMath(s), '75 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps');
  const g = ladderGoal({ move: 'new_vertical', sizing: s }, false, {});
  assert.deepEqual([g.leads, g.source], [3750, 'two_week']);
  assert.equal(g.why, '75 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps (Atlas: most of the 218 stay on the marketing-agency campaigns; this manufacturers test gets 75)');
  // A campaign that sends on weekends (local businesses / owners): 14 days.
  const wk = { ...s, days: WEEKEND_DAYS, weekends: true };
  assert.equal(twoWeekLeads(wk), 5250);
  assert.match(sendingMath(wk), /x 14 days \(sends on weekends\) ÷ 3 steps$/);
  assert.equal(sendDays({ weekends: true }), 14); assert.equal(sendDays(null), 10);
  // Scroll Stop: 20 senders for this vertical out of 88 → 20 x 15 x 10 ÷ 3 = 1,000 (was 1,600 on 88 inboxes x 14 days).
  assert.equal(twoWeekLeads(withPlanShare({ ...S({ inboxes: 88, running: 4, campaigns: 5 }), days: 10 }, { inboxes_for_campaign: 20, inboxes_why: 'senders are per vertical, 20 each' })), 1000);
  // Never all of the client's inboxes for a second campaign, even on sizing saved before today (even split).
  assert.equal(campaignInboxes({ campaigns: 3, inboxes: 218, perDay: 15, steps: 3 }).n, 72);
  // Old sizing (no share / days) is read again; today's is kept.
  assert.equal(freshSizing({ campaigns: 3, inboxes: 218, perDay: 15, steps: 3 }), null);
  assert.ok(freshSizing(s));
});

test('approval 2 reads the goal from today\'s sizing: an old plan\'s 14-day all-inbox sizing is replaced by the live read', () => {
  const plan = { move: 'new_vertical', sizing: { campaigns: 3, inboxes: 218, perDay: 15, steps: 3 } } as unknown as PlanT;
  const list = { leads: 900, companies: 3000, usable: 2500, sheet: '', tam: 40_000 } as unknown as ListFacts;
  const live = { ...withPlanShare(S(), { inboxes_for_campaign: 75, inboxes_why: 'a test next to the agency campaigns' })!, days: 10, weekends: false };
  const g = approval2Goal(plan, list, false, live, 0.5);
  assert.equal(g.leads, 3750);
  assert.match(g.why, /^75 inboxes for this campaign x 15\/day x 10 business days ÷ 3 steps \(Atlas: a test next to the agency campaigns\)$/);
  assert.doesNotMatch(g.why, /218 inboxes x|14 days/);
});

test('the build picks the same number: the list\'s cap and this campaign\'s share, whichever is smaller', () => {
  assert.equal(inboxPick(40, 20), 20);
  assert.equal(inboxPick(10, 75), 10);
  assert.equal(inboxPick(0, 20), 20, 'no list cap: the share');
  assert.equal(inboxPick(12, 0), 12, 'no share read: the list cap, as before');
  assert.equal(inboxPick(0, 0), 0);
});

test('sendCapacity: this campaign is never one of the "other" campaigns; its weekend days come from its record; Atlas\'s number is used', async () => {
  const WS = 'recBP0AXQ0UYfTYz1'; const ME = 'recCampMe00000001';
  const acc = (i: number) => ({ id: `recAcc${String(i).padStart(11, '0')}`, fields: { flduDcGap2GSsqUia: [WS], fldBP1gljUUM44JMk: 15 } });
  const camps = [{ id: ME, fields: { fldSsb4QjS9UyvKhj: '[Acme] Manufacturers', fldl5bZ644djPsBmN: [WS], fldGM1f8fNNu6ODo2: 0.1, fld9ybdYVtipVAQ7g: true } },
    { id: 'recCampMain000001', fields: { fldSsb4QjS9UyvKhj: '[Acme] Agencies', fldl5bZ644djPsBmN: [WS], fldGM1f8fNNu6ODo2: 0.3 } }];
  const at = { list: async (table: string, formula: string) => {
    if (table === 'tblMSOBJ0wMgxSg4l') return Array.from({ length: 10 }, (_, i) => acc(i)) as any;
    if (table === 'tblAVAA6uBPaMj28P') return (formula.startsWith('RECORD_ID') ? camps.filter((c) => formula.includes(c.id)) : camps) as any;
    return [];
  } };
  const s = (await sendCapacity(at, WS, 3, { campaignRec: ME, asked: 4, askedWhy: 'a test: 4 of 10' }))!;
  assert.deepEqual([s.inboxes, s.running, s.runningNames, s.share, s.days, s.weekends], [10, 1, ['[Acme] Agencies'], 4, 14, true]);
  assert.equal(s.shareWhy, 'Atlas: a test: 4 of 10');
  assert.equal(twoWeekLeads(s), 300, '4 x 15 x 14 ÷ 3');
  const even = (await sendCapacity(at, WS, 3, { campaignRec: 'recCampOther00001' }))!;
  assert.deepEqual([even.running, even.share, even.days], [2, 3, 10], 'a new campaign next to two running: 10 ÷ 3; weekdays by default');
});

test('the planner decides inboxes_for_campaign with a reason (examples are guidance, not fixed numbers)', () => {
  const keys = Object.keys((Plan as any).shape);
  assert.ok(keys.includes('inboxes_for_campaign') && keys.includes('inboxes_why'));
  assert.equal((PlanAsk as any).shape.inboxes_for_campaign.isOptional(), false, 'asked of the planner every time');
});

test('expand widens past the filter search: targeting text only, no example sites or exact phrases, hard filters kept', () => {
  const f = { icp_text: 'consumer electronics brands', domain: ['sony.co.uk'], phrase_match: ['consumer electronics brand'], relevance: 'BALANCED', country: ['US', 'GB'], revenue_range: '10000,100000', employee_range: '11,200', negate_sub_industry: ['E-COMMERCE/MARKETPLACE'] };
  assert.deepEqual(widenedSearchOf(f), { icp_text: 'consumer electronics brands', relevance: 'MAX_COVERAGE', country: ['US', 'GB'], revenue_range: '10000,100000', employee_range: '11,200', negate_sub_industry: ['E-COMMERCE/MARKETPLACE'] });
  assert.equal(widenedSearchOf({ country: ['US'], phrase_match: ['x'] }), null, 'no targeting text: nothing ranks the widened search');
  assert.equal(widenedSearchOf({ icp_text: 'x', country: ['US'] }), null, 'nothing to drop');
  const phase = { used: true, matching: 13_693, added: 120, widened: { added: 900 }, lookalikes: { companies: 637, tier1: 300 } };
  assert.match(searchLine({ lookalike: true, target: 2000, usable: 1600, phase }), /continued with filters \(~13,693 match the filters\); then widened \(targeting text only, no example sites or exact phrases\): \+900\.$/);
  assert.match(stopText({ stop: 'exhausted', target: 2000, usable: 1600, total: 1657, lookalike: true, phase }), /then the filter search, then the widened search\)\.$/);
  assert.match(stopText({ stop: 'target', target: 2000, usable: 2000, total: 2100, lookalike: true, phase }), /The widened search \(no example sites or exact phrases\) added 900\.$/);
});

test('the cards say the TAM was counted by the filters alone, without the lookalike search', () => {
  assert.equal(marketLine(13_693), 'Market: ~13,693 matching companies (Check TAM: the filters alone, counted without the lookalike search)');
  assert.equal(marketLine(null), '');
});
