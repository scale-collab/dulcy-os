// Alex 2026-12-02 (RULES.md): (1) "A list goal never comes from a guessed number": goal = 2 weeks of the client's sending
// (inboxes read live), capped by what the market has (TAM x measured yield); inboxes UNKNOWN = the market estimate, said
// plainly; the planner's lead_goal only with its goal_why. One goal on approval 2 (score, Final leads, "Goal … =", the
// shortfall). The MJJ Independent Retailers card (plan 11) said "goal 10,000 = the plan's size (inboxes UNKNOWN)".
// (2) Results: never "% per email" (old stored text is rewritten when shown), and interested % of replies is read next
// to the reply rate: above 6% replies, a campaign with good emails per interested is never weak on it alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approval2Goal, approval2Text, finalLeadsScore, judgedGoal, planFull, planLines, recommendMove, shownPlan, takeText, thesisSections, type CampaignStat, type ListFacts, type PlanT } from '../src/agents/campaignPlan.js';
import { ladderGoal, type LadderState } from '../src/leadlist/ladder.js';
import { sendCapacity } from '../src/agents/planFacts.js';
import { dropOldRate, highReplyText, perfLines, pool, readInterest, rewriteOldRates } from '../src/campaign/perfText.js';
import { topUpReadiness } from '../src/campaign/topup.js';
import { campaignAlerts } from '../src/hq/generators.js';
import { topUpRule } from '../src/hq/centerParity.js';
import type { CopyT } from '../src/agents/scribe.js';

// ---------- The MJJ plan-11 case ----------
const MJJ: PlanT = {
  move: 'new_vertical', campaign_name: '[MJJ Brilliant] US Independent Jewelry Retailers - DiscoLike (Wholesale)',
  why_move: 'Generic Emails sent 4,914 for 23 interested (0.47% per email), well above the agency average of 0.17%.',
  move_why: 'Retailers replied at 0.47% per email vs the agency 0.17%.',
  icp: 'US independent jewelry retailers', targeting: 'US independent jewelry stores; exclude chains', persona: 'Owners, buyers',
  pain: 'Inventory costs', dream_outcome: 'Better margins', proof: 'UNKNOWN', structure: 'Question → Proof → CTA',
  angles: [{ name: 'Wholesale prices', tests: 'offer', hypothesis: 'Owners buy on margin (0.47% per email last time)' }, { name: 'Fast restock', tests: 'pain point', hypothesis: 'h' }],
  objections_to_preempt: [], lead_goal: 10_000, questions_for_alex: [],
};
// The real funnel on Alex's card: ~10,375 matching companies, 4,781 found, 1,863 final leads (1,180 direct · 683 generic).
const MJJ_LADDER: LadderState = { type: 'test', goalLeads: 10_000, capacity: null, tam: 10_375, label: 'Goal: 10,000 leads', why: "the plan's size (inboxes UNKNOWN)", target: 4800, rungs: [], approvedTo: 4000, ended: 'top' };
const MJJ_LIST: ListFacts = { leads: 1863, direct: 1180, generic: 683, good: 1863, risky: 300, bad: 80, companies: 4781, usable: 4200, contactsUsable: 2249, contactsCut: 300, sheet: '', ladder: MJJ_LADDER, market: { exhausted: false, pulled: 4781, matching: 10_375 }, tam: 10_375 };
const COPY: CopyT = {
  email1: [{ angle: 'A - Wholesale prices (tests offer)', subject: 'prices', body: 'Hi {FIRST_NAME},\n\nQuick one.' }, { angle: 'B - Fast restock (tests pain point)', subject: 'restock', body: 'Hi {FIRST_NAME},\n\nAnother.' }],
  followups: [{ step: 2, purpose: 'bump', thread_reply: true, subject: '', body: 'Bump.' }], custom_variables: [], claims: [], questions_for_alex: [], notes: '',
};

test('list goal (Alex 2026-12-02): inboxes UNKNOWN = the market estimate, never the plan\'s own lead_goal without goal_why', () => {
  // The planner's 10,000 with no reason and no inboxes read: the market (TAM x measured yield), said plainly.
  const g = ladderGoal(MJJ, false, { tam: 10_375, yield: 1863 / 4781 });
  assert.equal(g.leads, 4100);
  assert.equal(g.source, 'market');
  assert.match(g.why, /^what this market has \(~10,375 companies x 0\.4 leads each\); the client's sending inboxes could not be read, so the market is the goal$/);
  assert.doesNotMatch(g.why, /plan's size/);
  // Nothing known at all: 2,000 as the last resort, never the plan's 10,000.
  assert.equal(ladderGoal(MJJ).leads, 2000);
  // The planner's number counts only with its reason (a small or targeted market), and then only when smaller.
  assert.equal(ladderGoal({ ...MJJ, lead_goal: 1500, goal_why: 'only retailers who already carry lab-grown' }, false, { tam: 10_375, yield: 0.39 }).leads, 1500);
  assert.equal(ladderGoal({ ...MJJ, goal_why: 'a guess' }, false, { tam: 10_375, yield: 0.39 }).leads, 4100, 'a bigger "targeted" number never beats the market');
  // Inboxes read: 2 weeks of THIS campaign's sending is the goal and the market caps it. Sizing saved before 2026-12-02
  // (no share) = an even split: 120 inboxes ÷ 2 campaigns = 60 x 15/day x 10 business days ÷ 3 steps = 3,000 (< the market's 4,100).
  const sizing = { campaigns: 2, inboxes: 120, perDay: 15, steps: 3 };
  const two = ladderGoal({ ...MJJ, sizing }, false, { tam: 10_375, yield: 0.39 });
  assert.deepEqual([two.leads, two.source], [3000, 'two_week']);
  assert.equal(two.why, '60 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps (an even split: 120 inboxes ÷ 2 campaigns)');
  // Under 2,000 (Alex 2026-12-04): 75 inboxes ÷ 2 = 37 x 15/day x 10 days ÷ 3 = 1,850 for 2 weeks, raised to the 2,000
  // floor because the market (4,100) has it.
  const low = ladderGoal({ ...MJJ, sizing: { ...sizing, inboxes: 75 } }, false, { tam: 10_375, yield: 0.39 });
  assert.deepEqual([low.leads, low.source, low.why], [2000, 'plan', '2,000 leads minimum for a test list (2 weeks of sending is 1,850)']);
});

test('approval 2 (plan 11): the goal reads the sending live; the score, Final leads, "Goal … =" and the shortfall show ONE number', () => {
  // Live sending read (an old plan with no sizing): Atlas gave this campaign 54 of the 75 inboxes: 2 weeks = 2,700 < the market ~4,043.
  const live = { campaigns: 2, inboxes: 75, perDay: 15, steps: 3, share: 54, shareWhy: 'Atlas: the main campaign keeps the rest', days: 10, weekends: false, running: 1 };
  const list: ListFacts = { ...MJJ_LIST, goal: approval2Goal(MJJ, MJJ_LIST, false, live) };
  const card = approval2Text(MJJ, COPY, null, list).issue.split('\n');
  const j = judgedGoal(list); const f = finalLeadsScore(list);
  assert.deepEqual([j.leads, f.vs, f.score], [2700, 2700, 'OK']);
  assert.ok(card.includes('Final leads: 1,863 (1,180 direct · 683 generic) · goal 2,700 · 0.44 per company · OK'), card.join('\n'));
  assert.ok(card.includes('Goal 2,700 = 54 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps (Atlas: the main campaign keeps the rest)'), card.join('\n'));
  assert.ok(card.includes('⚠️ Short of goal by 837. 4,781 of ~10,375 matching companies pulled; more can be pulled.'));
  assert.doesNotMatch(card.join('\n'), /10,000|plan's size|inboxes UNKNOWN/);

  // Sending still unknown: the market estimate, the same 4,043 everywhere, with the reason in plain words.
  const m: ListFacts = { ...MJJ_LIST, goal: approval2Goal(MJJ, MJJ_LIST, false, null) };
  const lines = approval2Text(MJJ, COPY, null, m).issue.split('\n');
  assert.deepEqual([judgedGoal(m).leads, finalLeadsScore(m).vs, finalLeadsScore(m).score], [4043, 4043, 'Low']);
  assert.ok(lines.includes('Final leads: 1,863 (1,180 direct · 683 generic) · goal 4,043 (what the market has) · 0.44 per company · Low'), lines.join('\n'));
  assert.ok(lines.includes("Goal 4,043 = what this market has (~10,375 companies x 0.39 leads each); the client's sending inboxes could not be read, so the market is the goal"));
  assert.ok(lines.includes('⚠️ Short of goal by 2,180. 4,781 of ~10,375 matching companies pulled; more can be pulled.'));
  assert.doesNotMatch(lines.join('\n'), /10,000|8,137/);

  // A market smaller than 2 weeks of sending that is used up: a note, never a warning.
  const used: ListFacts = { ...MJJ_LIST, market: { exhausted: true, pulled: 4781, matching: 4781 } };
  const u = approval2Text(MJJ, COPY, null, { ...used, goal: approval2Goal(MJJ, used, false, { campaigns: 1, inboxes: 100, perDay: 15, steps: 3 }) }).issue;
  assert.match(u, /\nGoal 1,863 = what this market has \(market used up\)$/);
  assert.doesNotMatch(u, /⚠️/);
});

test('sendCapacity (Alex 2026-12-02: "just do the math"): 0-limit inboxes are not counted, a campaigns read failure keeps the inboxes, EmailBison is the fallback', async () => {
  const WS = 'recBP0AXQ0UYfTYz1';
  const acc = (limit: unknown, ws = WS) => ({ id: `rec${Math.random().toString(36).slice(2, 16).padEnd(14, 'x')}`, fields: { flduDcGap2GSsqUia: [{ id: ws }], fldBP1gljUUM44JMk: limit } });
  const at = (accounts: unknown[], campaigns: unknown[] | 'fail', ws: unknown[] = []) => ({
    list: async (table: string) => {
      if (table === 'tblMSOBJ0wMgxSg4l') return accounts as any;
      if (table === 'tblAVAA6uBPaMj28P') { if (campaigns === 'fail') throw new Error('422'); return campaigns as any; }
      if (table === 'tblcjRBGJEWh5KgOt') return ws as any;
      return [];
    },
  });
  const accounts = [acc(15), acc(15), acc(0), acc(''), acc(15, 'recOTHERxxxxxxxxx')];
  const running = [{ id: 'c1', fields: { fldl5bZ644djPsBmN: [WS], fldGM1f8fNNu6ODo2: 0.3 } }, { id: 'c2', fields: { fldl5bZ644djPsBmN: [WS], fldGM1f8fNNu6ODo2: 0.8 } }];
  const base = (x: any) => x && { campaigns: x.campaigns, inboxes: x.inboxes, perDay: x.perDay, steps: x.steps, source: x.source };
  const a = await sendCapacity(at(accounts, running), WS);
  assert.deepEqual(base(a), { campaigns: 2, inboxes: 3, perDay: 15, steps: 3, source: 'email accounts' }, '0/day is not sending; empty = 15/day; a campaign past 60% is being replaced');
  assert.deepEqual([a!.share, a!.days, a!.weekends, a!.running], [1, 10, false, 1], 'no number from Atlas: an even split; 10 business days');
  const f = await sendCapacity(at(accounts, 'fail'), WS);
  assert.deepEqual(base(f), { campaigns: 1, inboxes: 3, perDay: 15, steps: 3, source: 'email accounts' }, 'the campaigns read failing never loses the inboxes');
  assert.equal(f!.share, 3);
  // No inbox on the client records: EmailBison's sender inboxes for the client's workspace.
  const bison = async (team: number) => (team === 80 ? [{ status: 'connected' }, { status: 'connected' }, { status: 'disconnected' }] : []);
  assert.deepEqual(base(await sendCapacity(at([], [], [{ id: WS, fields: { ID: 80 } }]), WS, 3, { bison })), { campaigns: 1, inboxes: 2, perDay: 15, steps: 3, source: 'EmailBison sender inboxes' });
  assert.equal(await sendCapacity(at([], []), WS), null, 'nothing anywhere: UNKNOWN, never a made-up number');
});

test('old "% per email" text is rewritten when shown (the stored plan is never changed)', () => {
  assert.equal(rewriteOldRates('Generic Emails sent 4,914 for 23 interested (0.47% per email)… agency average of 0.17%'),
    'Generic Emails sent 4,914 for 23 interested (1 interested per 214 emails)… agency average of 1 interested per 588 emails');
  assert.equal(rewriteOldRates('0.19% interested per email vs agency 0.17%'), '1 interested per 526 emails vs agency 1 interested per 588 emails');
  assert.equal(rewriteOldRates('2.1 interested per 1,000 sent'), '1 interested per 476 emails');
  assert.equal(rewriteOldRates('Reply rate 3% and 15% of replies interested; agency 3% reply'), 'Reply rate 3% and interested replies; agency 3% reply', 'reply rates are never touched; interested % of replies is not shown (Alex 2026-12-02: two numbers only)');
  assert.equal(dropOldRate('At or near the agency average (client 0.19% interested per email vs agency 0.17%): top off.'), 'At or near the agency average: top off.');
  const before = JSON.stringify(MJJ);
  const shown = [...planLines(MJJ), ...planFull(MJJ), ...thesisSections(MJJ).flatMap((x) => [x.text, ...(x.more ?? [])]), takeText('I expect 0.5% interested per email again.')].join('\n');
  assert.doesNotMatch(shown, /%\s*(?:interested\s+)?per email|interested per email/);
  assert.match(shown, /1 interested per 214 emails/);
  assert.equal(JSON.stringify(MJJ), before, 'the stored plan is not changed');
  assert.equal(shownPlan(MJJ).angles[0].hypothesis, 'Owners buy on margin (1 interested per 213 emails last time)');
});

test('high reply rate (Alex 2026-12-02): low interested % of replies with good emails per interested is NOT weak', () => {
  // 3,800 sent, 361 replies (9.5%), 33 interested = 9% of replies but 1 interested per 115 emails (agency: 1 per 588).
  const camp = { sent: 3800, replies: 361, interested: 33 };
  // 12,540 sent, 1,191 replies (9.5%), 33 interested: 1 per 380 emails, worse than a 1 per 100 benchmark.
  const c = { sent: 12_540, replies: 1191, interested: 33 };
  const r = readInterest(camp, 588);
  assert.deepEqual([r.high, r.underTarget, r.okByEmails, r.perInterested], [true, true, true, 115]);
  assert.equal(r.text, 'Reply rate 9.5% (high), so 9% of replies interested is still 1 interested per 115 emails (agency: 1 per 588)');
  assert.equal(readInterest(c, 100).okByEmails, false, 'worse than the benchmark: still judged');
  assert.equal(readInterest({ sent: 3800, replies: 150, interested: 13 }, 588).okByEmails, false, 'a 3.9% reply rate is normal: the 15% line stands');
  // Results are two numbers only (Alex 2026-12-02): no interested % of replies on the shown lines.
  assert.deepEqual(perfLines(pool([{ ...camp, meetings: 3 }]), { perInterested: 588, perMeeting: 3400 }), ['1 interested per 115 emails (agency: 1 per 588)', '1 meeting per 1,267 emails (agency: 1 per 3,400)']);
  assert.equal(highReplyText({ replies: 150, repliesInterested: 13, repliesSent: 3800 }), '', 'not high: the normal line');
  // The top-up rule (engine and HQ).
  const t = topUpReadiness({ interestedRate: 9.1, replyRate: 9.5, bounceRate: 1, progress: 70, emailsPerInterested: 115, benchmarkPerInterested: 588 });
  assert.equal(t.ok, true); assert.match(t.notes?.[0] ?? '', /^Reply rate 9\.5% \(high\), so 9\.1% of replies interested is still 1 interested per 115 emails \(benchmark: 1 per 588\): not weak$/);
  const bad = topUpReadiness({ interestedRate: 9.1, replyRate: 9.5, emailsPerInterested: 900, benchmarkPerInterested: 588 });
  assert.equal(bad.ok, false); assert.match(bad.reasons[0], /worse than the benchmark 1 per 588/);
  assert.equal(topUpReadiness({ interestedRate: 9.1, replyRate: 3 }).ok, false, 'a normal reply rate: the 15% rule as before');
  assert.deepEqual(topUpRule(camp, 588), { ruleMet: true, note: r.text });
  assert.deepEqual(topUpRule(camp, 50), { ruleMet: false, note: 'Reply rate 9.5% (high), so 9% of replies interested is 1 interested per 115 emails (agency: 1 per 50)' });
  // Atlas's health alert: interested under 10% of replies is not raised for a high-reply campaign doing well per email.
  const row = { id: 'recC', name: 'MJJ Retailers', client: 'recW', status: 'Active', progress: 0.5, contacted: 3000, bounced: 10, ...camp, sent: 3800 };
  assert.deepEqual(campaignAlerts(row, 'MJJ', 588).map((a) => a.code), []);
  const low = campaignAlerts(row, 'MJJ', 50);
  assert.deepEqual(low.map((a) => a.code), ['interested']);
  assert.match(low[0].note, /Reply rate 9\.5% \(high\)/);
  // recommendMove judges by emails per interested (unchanged), and shows the high reply rate next to interested %.
  const stat = (name: string, sent: number, interested: number, replies: number): CampaignStat => ({ id: name, name, client: name === 'A' ? 'recA' : 'recB', sent, interested, replies, meetings: 1, progress: 0.7, status: 'Active', canNewOffer: true });
  const mv = recommendMove([stat('A', 3800, 33, 361)], [stat('A', 3800, 33, 361), stat('B', 20_000, 34, 600)]);
  assert.equal(mv.move, 'top_off');
  assert.equal(mv.numbers?.length, 2, "two numbers only (Alex 2026-12-02): the high reply rate is not a shown result");
  assert.match(mv.numbers?.[0] ?? "", /^1 interested per 115 emails/);
  assert.doesNotMatch(mv.why, /bust|below the 15%|per email/);
});

test('2026-12-02: Atlas\'s older takes lose their "% per email" rates too', () => {
  const a = rewriteOldRates('Industrial Robotics got 9 interested from 7,712 sent (0.12%) with a lead magnet');
  assert.match(a, /9 interested from 7,712 sent \(1 interested per 857 emails\)/);
  const b = rewriteOldRates('In-App Use A/B Direct ran 0.36% (4 of 1,124), and vs 0.17% average');
  assert.match(b, /ran 1 interested per 281 emails \(4 of 1,124\)/);
  assert.match(b, /vs agency average of 1 interested per 588 emails/);
  const c = rewriteOldRates('the manufacturing offer: 0.28% interested on Direct (7 of 2,461) and 0.24% on Generic (13 of 5,517)');
  assert.match(c, /1 interested per 352 emails on Direct \(7 of 2,461\)/);
  assert.match(c, /1 interested per 424 emails on Generic \(13 of 5,517\)/);
  // A bounce or reply rate is never touched.
  assert.equal(rewriteOldRates('bounced 6.64-10.23%, reply rate 4.2% (12 of 286), reply rate 1.2% (3 of 250)'), 'bounced 6.64-10.23%, reply rate 4.2% (12 of 286), reply rate 1.2% (3 of 250)');
});
