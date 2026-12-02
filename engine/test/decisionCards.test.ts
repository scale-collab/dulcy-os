// Decision cards Alex can read (2026-11-30, his live test of approval 2: the Issue showed "x" and the Checked was one
// long bullet list mixing list numbers, yield math, provider tips and the copy split one bullet per line; "I want to
// see what the scripts are and how many leads we have. That's basically it."; then "hard cold facts for each thing,
// properly spaced", "no garbage lines"). Engine card text (approval 1 and 2) and the HQ screen's parser
// (hq/web/src/cardText.ts, pure, loaded as it ships), on a new card and on an old card already in Airtable.
// Then (2026-11-30 evening, "a little too literal"): approval 2 shows the list funnel with percentages and a Good / OK /
// Low score per line, the goal says where it comes from, the shortfall never says the market "only has" N unless the
// market is really used up; cards-refresh rewrites open cards.
// Round 3 (2026-11-30 night, "This looks a lot better… I like the colors"): campaign cards come from Atlas; approval 2
// has Atlas's take on top, the market (TAM) above Companies, "Signals checked", and the copy grouped by email (Email 1
// holds Variant A and B); approval 1 says what we learned and the move; the offer and the proof are searched for before
// anything is called UNKNOWN; list goals are 2,000+ by default (never the inboxes), judged against the goal and the
// market; verified good 60% / 50%. Fake data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { approval2Text, approvalText, atlasTake, replyDigest, similarity, similarCampaigns, finalLeadsScore, funnelLines, goalLine, leadsLine, listFacts, refreshCards, score, shortfallLine, NORMS, type ListFacts, type PlanT } from '../src/agents/campaignPlan.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { memAirtable } from './fakes/airtableMem.js';
import { clientSiteText, copyBlocks, copyNote, htmlText, proofLinks, STYLE_BLEND, type CopyT } from '../src/agents/scribe.js';
import type { LadderState } from '../src/leadlist/ladder.js';
import { checkSignals, mergeSignals, signalsFromText, signalsLine } from '../src/leadlist/signals.js';
import { actualLine, leadMaxClient, listHistory, offerFor, proofCandidates, proofFor, recordListActuals } from '../src/agents/planFacts.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const web: any = await import(new URL('../../../hq/web/src/cardText.ts', import.meta.url).href);

const PLAN: PlanT = {
  move: 'top_off', why_move: 'Interested replies came from sports brands.', campaign_name: '[Acme Media] US/UK Mobile Apps & Games - DiscoLike (Creator Shortlist)',
  icp: 'US/UK mobile app and game studios, $10M+, 11-200 staff', targeting: 'x', persona: 'Founders, heads of marketing and UA', pain: 'Paid UA is expensive', dream_outcome: 'Cheaper installs',
  proof: '2.39M views and 28,560 clicks from ten creators (client file: Monster Game case study)', offer: 'Two hand-picked creators for their app, free shortlist', structure: 'Offer → Proof → CTA',
  angles: [{ name: '2 creators for {COMPANY}', tests: 'offer', hypothesis: 'h1' }, { name: 'The campaign breakdown', tests: 'solution angle', hypothesis: 'h2' }],
  objections_to_preempt: [], lead_goal: 2000, questions_for_alex: [],
};
const COPY: CopyT = {
  email1: [
    { angle: 'A - 2 creators for {COMPANY} (tests offer)', subject: 'creators', body: 'Hi {FIRST_NAME},\n\nI\'ve got a few creators in the {APP_CATEGORY} space.\n\nWant me to send over the 2 I\'d start with?' },
    { angle: 'B - The breakdown (tests solution angle)', subject: 'creators', body: 'Hi {FIRST_NAME},\n\nTen creators drove 2.39 million views.\n\nWant me to send it over?' },
  ],
  followups: [
    { step: 2, purpose: 'Clarify we are an agency', thread_reply: true, subject: '', body: 'Just a bit more on what I meant.\n\nWe\'re an agency.' },
    { step: 3, purpose: 'Easy later option', thread_reply: false, subject: 'later', body: 'In case now isn\'t the time.' },
    { step: 4, purpose: 'Break-up', thread_reply: true, subject: '', body: 'Last one from me.' },
  ],
  custom_variables: [{ name: 'APP_CATEGORY', find: 'the type of app', fallback: 'mobile app' }], claims: [],
  questions_for_alex: ['The Monster Game result (2.39M views): not in the client file and not found on their site (acme.example)'],
  notes: 'x',
};
/** The ladder of a list that stopped short: 545 leads against the 2,000+ default (round 3: never the inboxes' 7,000). */
const LADDER: LadderState = {
  type: 'test', goalLeads: 2000, capacity: null, why: 'the default per campaign', tam: 31854, label: 'Goal: 2,000+ leads',
  target: 2493, rungs: [], approvedTo: 30000, ended: 'tam', flag: 'The market can\'t supply more: 545 leads, short of the 2,000 goal',
  note: 'Measured 0.2 leads/company on 2,493 companies → 545 leads; DiscoLike has no more matching companies (TAM used up), so the list ends here',
  lowYield: 'Yield is low (0.2 leads/company). It could go up if you tick "Use LeadMagic Fallback" (LeadMagic credits, 1 per email found); or set "relevance": "max_coverage" (DiscoLike bills per contact record, ~$0.002 each).',
};
const SHEET = 'https://docs.google.com/spreadsheets/d/fakeSheet000/edit#gid=1';
/** The GMG-like list: the similarity search stopped at 2,533 of ~31,854 matching companies (not the market). */
const MARKET = { exhausted: null, pulled: 2533, matching: 31854 };
const LIST: ListFacts = { leads: 545, direct: 106, generic: 439, good: 545, risky: 804, bad: 120, companies: 2533, usable: 2493, companyRate: '0.984', contactsUsable: 1500, contactsCut: 400, contactRate: '0.79', sheet: SHEET, ladder: LADDER, market: MARKET, tam: 31854 };
const GARBAGE = /LeadMagic|max_coverage|\$0\.002|leads\/company|TAM used up|Measured|DiscoLike bills|credits|only has|inboxes can send/;
const FUNNEL = [
  'Companies: 2,533 found → 2,493 usable (98%) · Good',
  'Contacts: 1,900 found → 1,500 usable (79%) · OK',
  'Emails verified: 545 good (37%) · 804 risky · 120 bad · Low',
  `Final leads: 545 (106 direct · 439 generic) · goal 2,000 · 0.22 per company · Low · Sheet: ${SHEET}`,
];
// Atlas's take (Alex 2026-11-30): WHY it will work and the success expected, never the counts shown below it.
const NUMBERS = ['1 interested per 393 emails (agency: 1 per 601)', '1 meeting per 2,900 emails (agency: 1 per 3,400)', '12% of replies interested (target 15%)'];
const TAKE = 'Atlas\'s take: It should work because it is lookalikes of the companies that already replied in US/UK Mobile Apps & Games, with proof "2.39M views and 28,560 clicks from ten creators". No history yet: the first ~1,000 emails set the baseline. The list is thin, so it runs out sooner.';
const ISSUE2 = [TAKE, 'Market: ~31,854 matching companies (Check TAM: the filters alone, counted without the lookalike search)', ...FUNNEL, 'Goal 2,000 = the default per campaign', '⚠️ Short of goal by 1,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.'];

test('Approval 2: Atlas\'s take on top, the market above Companies, the funnel with % and a score per line, the goal\'s source, one honest shortfall line', () => {
  const a = approval2Text(PLAN, COPY, null, LIST, 'portal');
  assert.deepEqual(a.issue.split('\n'), ISSUE2);
  assert.notEqual(a.issue.trim(), 'x');
  assert.doesNotMatch(a.details, /note \(Scribe\): x/, 'a note that says nothing is dropped');
  assert.match(a.details, /^Scores: companies usable Good 80%\+, OK 70%\+ .* emails verified good Good 60%\+, OK 50-59% \(not a stopper\) · final leads Good at 90%\+ of the goal/m, 'the score ranges are in the team details');
  assert.match(a.fix, /❌ = I hold the copy for your notes and Scribe rewrites it\./, 'Atlas speaks on his card');
  assert.equal(copyNote('x'), ''); assert.equal(copyNote('Tests offer vs solution, same proof.'), 'Tests offer vs solution, same proof.');
  assert.doesNotMatch(a.issue + a.checked + a.details, GARBAGE, 'no yield math, provider tips, costs, inbox capacity or "only has" anywhere on the card');
  assert.equal(leadsLine({ ...LIST, good: 500 }), `545 leads ready (106 direct, 439 generic), 500 verified Good · Sheet: ${SHEET}`);
  assert.match(leadsLine(undefined), /^Leads: UNKNOWN/);
  // The take: the model's (kept on the plan) when there is one, else the rule-based WHY from the real history.
  const withHistory = { ...PLAN, numbers: NUMBERS };
  assert.equal(atlasTake(withHistory, COPY, { ...LIST, leads: 2765, good: 2765, risky: 300, bad: 100 }, null),
    'Atlas\'s take: It should work because it is lookalikes of the companies that already replied in US/UK Mobile Apps & Games, with proof "2.39M views and 28,560 clicks from ten creators". I expect ~1 interested per 393 emails again (agency 1 per 601), then 1 meeting per ~2,900 emails. The list is a good size for this market.');
  const stored = 'Mobile apps is where their interest is (6 of 10 interested replies); this keeps the MSM proof they asked about. I expect ~1 interested per 400 emails, better than the 1 per 601 agency average.';
  assert.equal(atlasTake(PLAN, COPY, LIST, null, stored), `Atlas's take: ${stored}`);
  for (const t of [atlasTake(PLAN, COPY, LIST, null), atlasTake(withHistory, COPY, LIST, { left: ['x'] })]) assert.doesNotMatch(t, /\d+ emails;|final leads|copy questions?|flagged/, 'never the card\'s counts');
});

test('Scores (Alex 2026-11-30): final leads judged against the goal and the market, not a fixed number; verified good 60% / 50%', () => {
  assert.deepEqual([score(80, NORMS.companyUsable), score(75, NORMS.companyUsable), score(69, NORMS.companyUsable)], ['Good', 'OK', 'Low']);
  assert.deepEqual([score(80, NORMS.contactUsable), score(70, NORMS.contactUsable), score(50, NORMS.contactUsable)], ['Good', 'OK', 'Low']);
  assert.deepEqual([score(60, NORMS.verifyGood), score(55, NORMS.verifyGood), score(50, NORMS.verifyGood), score(49, NORMS.verifyGood)], ['Good', 'OK', 'OK', 'Low']);
  // "2,765 leads for a very specific Shopify DTC list is pretty good, so why Low?" — 2,765 against the 2,000+ goal: Good.
  const shopify: ListFacts = { leads: 2765, direct: 2100, generic: 665, good: 2765, risky: 900, bad: 300, companies: 9000, usable: 6100, contactsUsable: 4000, contactsCut: 1000, sheet: '', tam: 9800 };
  assert.deepEqual(finalLeadsScore(shopify), { score: 'Good', vs: 2000, against: 'goal' });
  assert.match(funnelLines(shopify)[3], /^Final leads: 2,765 \(2,100 direct · 665 generic\) · goal 2,000 · 0\.45 per company · Good$/, 'a low per-company yield no longer makes it Low');
  // "B2B manufacturers ~2,000 is good".
  assert.equal(finalLeadsScore({ ...shopify, leads: 1950 }).score, 'Good');
  assert.equal(finalLeadsScore({ ...shopify, leads: 1300, companies: 3000 }).score, 'OK', '65% of the goal, with most of the market still unpulled');
  assert.equal(finalLeadsScore({ ...shopify, leads: 1300 }).score, 'Good', '9,000 of ~9,800 companies pulled: about all this market gives');
  // A small market: judged against what it can give (TAM × the list's own leads per company pulled), not the 2,000.
  const niche: ListFacts = { ...shopify, leads: 700, companies: 1000, usable: 900, tam: 1100 };
  assert.deepEqual(finalLeadsScore(niche), { score: 'Good', vs: 770, against: 'market' });
  assert.match(funnelLines(niche)[3], / · goal 770 \(what the market has\) · 0\.78 per company · Good$/, 'one goal on the card (Alex 2026-12-02): the market, not 2,000 next to it');
  assert.equal(finalLeadsScore({ ...niche, market: { exhausted: true, pulled: 1000, matching: 1000 } }).score, 'Good', 'the market used up: everything there was');
  // A targeted list with its own smaller goal (past interested leads).
  assert.equal(finalLeadsScore({ ...niche, tam: null, goal: { type: 'test', leads: 600, why: 'past interested leads only' } }).score, 'Good');
  const good = funnelLines({ ...LIST, leads: 2400, direct: 2000, generic: 400, good: 2400, risky: 600, bad: 100, contactsUsable: 3400, contactsCut: 600 });
  assert.deepEqual(good.slice(1), ['Contacts: 4,000 found → 3,400 usable (85%) · Good', 'Emails verified: 2,400 good (77%) · 600 risky · 100 bad · Good', `Final leads: 2,400 (2,000 direct · 400 generic) · goal 2,000 · 0.96 per company · Good · Sheet: ${SHEET}`]);
  // Read from the Lead List record (field ids from airtable/bridge.ts F): Airtable percent fields hand back fractions; TAM from TAM Check.
  const rec = { [F.sourceCount]: 2533, [F.companyGood]: 2493, [F.companyFitRate]: 0.984, [F.contactGood]: 1500, [F.contactBad]: 400, [F.contactFitRate]: 0.79,
    [F.verifyGood]: 545, [F.verifyRisky]: 804, [F.verifyBad]: 120, [F.finalDirect]: 106, [F.finalGeneric]: 439, [F.leads]: 545, [F.sheetLink]: SHEET, [F.tamCheck]: JSON.stringify({ status: 'complete', count: 31854 }) };
  const read = listFacts(rec, LADDER);
  assert.equal(read.tam, 31854);
  assert.deepEqual(funnelLines(read), FUNNEL);
  assert.deepEqual(funnelLines(listFacts({}, null)), ['Companies: UNKNOWN', 'Contacts: UNKNOWN', 'Emails verified: 0 good · 0 risky · UNKNOWN bad', 'Final leads: 0 (0 direct · 0 generic) · goal 2,000 · Low'], 'empty fields = UNKNOWN, never a made-up %');
  assert.deepEqual(funnelLines(listFacts({ [F.companyGood]: 90, [F.companyFitRate]: 0.9, [F.contactGood]: 300, [F.contactFitRate]: 0.75 }, null)).slice(0, 2),
    ['Companies: 90 usable (90%) · Good', 'Contacts: 300 usable (75%) · OK'], 'a missing count uses the rate field');
});

test('Goal and shortfall: 2,000+ by default (never the inboxes), the plan\'s own reason, lead-maxing; "the market is used up" only when the expand said so', () => {
  assert.equal(goalLine(LADDER), 'Goal 2,000 = the default per campaign');
  assert.equal(goalLine({ type: 'test', leads: 3500, why: 'vocational schools are a 2,000-4,000 market' }), 'Goal 3,500 = vocational schools are a 2,000-4,000 market');
  assert.equal(goalLine({ type: 'max', leads: null, why: 'lead-maxing client: as many as the market gives' }), 'Goal: as many as possible = lead-maxing client (the market size decides)');
  assert.equal(goalLine({ ...LADDER, why: undefined, goalLeads: 5000 }), 'Goal 5,000 = the size in the plan', 'an older ladder without a reason');
  assert.equal(goalLine(null), '');
  assert.equal(shortfallLine({ ...LADDER, ended: 'goal' }, 7200, MARKET), '', 'goal reached: no line');
  assert.equal(shortfallLine(LADDER, 545, { exhausted: true, pulled: 2533, matching: 2540 }), 'Market used up: 545 leads is what it has (2,533 of ~2,540 matching companies pulled).', 'a small market is a note, never a warning (Alex 2026-11-30)');
  assert.equal(shortfallLine(LADDER, 545, { exhausted: false, pulled: 2533, matching: 31854 }), '⚠️ Short of goal by 1,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.');
  assert.equal(shortfallLine(LADDER, 545, null), '⚠️ Short of goal by 1,455.', 'ended "tam" on an older expand result (no marketExhausted): never "this market only has"');
  assert.equal(shortfallLine({ ...LADDER, ended: 'declined' }, 545), '⚠️ Short of goal by 1,455: you said no to a bigger list.');
  assert.equal(shortfallLine({ ...LADDER, ended: undefined }, 545, MARKET), 'List still growing: 545 of 2,000 so far.');
  assert.equal(shortfallLine({ ...LADDER, goalLeads: 7000 }, 545, null, 2000), '⚠️ Short of goal by 1,455.', 'an old 7,000 inbox goal is judged against today\'s 2,000+');
  assert.equal(shortfallLine(LADDER, 545, null, null), '', 'lead-maxing: no goal to be short of');
  // Lead-maxing clients (a flag per client; LEAD_MAX_CLIENTS, default Twenty West).
  assert.equal(leadMaxClient(undefined, 'Twenty West'), true);
  assert.equal(leadMaxClient(undefined, 'Twenty West LLC'), true);
  assert.equal(leadMaxClient(undefined, 'Acme Media'), false);
  assert.equal(leadMaxClient(['recWsLeadMax00001'], 'Acme Media', 'recWsLeadMax00001'), true);
});

test('Approval 2: the copy is ONE block per email (Email 1 holds Variant A and B, labelled inside; Email 4 when it exists); the rest is details for the team', () => {
  const a = approval2Text(PLAN, COPY, { left: ['Email 3: 80 words'] }, LIST, 'portal');
  assert.equal(a.checked, copyBlocks(COPY, ['offer', 'solution angle']));
  assert.equal(a.checked, [
    '*Email 1*', 'Variant A · tests offer', 'Subject: creators', '', 'Hi {FIRST_NAME},', '', 'I\'ve got a few creators in the {APP_CATEGORY} space.', '', 'Want me to send over the 2 I\'d start with?', '',
    'Variant B · tests solution angle', 'Subject: creators', '', 'Hi {FIRST_NAME},', '', 'Ten creators drove 2.39 million views.', '', 'Want me to send it over?', '',
    '*Email 2 · same thread*', 'Just a bit more on what I meant.', '', 'We\'re an agency.', '',
    '*Email 3*', 'Subject: later', '', 'In case now isn\'t the time.', '',
    '*Email 4 · same thread*', 'Last one from me.'].join('\n'));
  assert.doesNotMatch(a.checked, /purpose|Clarify we are|Variables|APP_CATEGORY\} =|Question|QA passed|Goal:/, 'only the emails');
  for (const x of ['Email 2 purpose: Clarify we are an agency', '{APP_CATEGORY} = the type of app (if not found: "mobile app")', '⚠️ Still flagged: Email 3: 80 words', 'Copy question: The Monster Game result (2.39M views): not in the client file and not found on their site (acme.example)'])
    assert.ok(a.details.split('\n').includes(x), x);
  assert.match(copyBlocks({ ...COPY, email1: [COPY.email1[0]] }), /^\*Email 1\*\nSubject: creators\n\nHi/, 'one variant: no label');
});

test('HQ screen, new card: Atlas\'s take, market, the funnel (text + score) + sheet + goal + shortfall + signals; Email 1 with its variants inside; team details apart', () => {
  const a = approval2Text(PLAN, COPY, null, { ...LIST, requirements: [{ key: 'meta_pixel', label: 'Meta pixel', hard: false, status: 'checked', match: 1240, of: 7033, unknown: 193 }, { key: 'shopify', label: 'Shopify', hard: true, status: 'filter' }] }, 'portal');
  assert.equal(web.isApproval2({ action: 'Approve Campaign Copy', title: a.title }), true);
  const v = web.approval2View(a.issue, a.checked, a.details)!;
  assert.equal(v.take, TAKE.replace(/^Atlas's take: /, ''));
  assert.equal(v.market, 'Market: ~31,854 matching companies (Check TAM: the filters alone, counted without the lookalike search)');
  assert.equal(v.signals, "Requirements: Meta pixel: 1,240 of 7,033 companies (193 can't be verified) · Shopify: Required (filter)");
  assert.deepEqual(v.funnel, [
    { label: 'Companies', text: '2,533 found → 2,493 usable (98%)', score: 'Good' },
    { label: 'Contacts', text: '1,900 found → 1,500 usable (79%)', score: 'OK' },
    { label: 'Emails verified', text: '545 good (37%) · 804 risky · 120 bad', score: 'Low' },
    { label: 'Final leads', text: '545 (106 direct · 439 generic) · goal 2,000 · 0.22 per company', score: 'Low' },
  ]);
  assert.equal(v.leads, '');
  assert.equal(v.sheet, SHEET);
  assert.equal(v.goal, 'Goal 2,000 = the default per campaign');
  assert.equal(v.shortfall, '⚠️ Short of goal by 1,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.');
  // A card posted earlier today ("545 leads ready … · Sheet" + "this market only has 545") reads honestly too.
  const today = web.approval2View(`545 leads ready (106 direct, 439 generic), all verified Good · Sheet: ${SHEET}\n⚠️ Short of the 7,000 goal: this market only has 545.`, a.checked)!;
  assert.deepEqual([today.leads, today.sheet, today.shortfall, today.funnel.length, today.take], ['545 leads ready (106 direct, 439 generic), all verified Good', SHEET, '⚠️ Short of goal by 6,455.', 0, '']);
  assert.deepEqual(v.emails.map((e: any) => [e.head, e.subject, (e.variants ?? []).map((x: any) => [x.label, x.subject])]), [
    ['Email 1', null, [['Variant A · tests offer', 'creators'], ['Variant B · tests solution angle', 'creators']]], ['Email 2 · same thread', null, []], ['Email 3', 'later', []], ['Email 4 · same thread', null, []]]);
  assert.equal(v.emails[0].variants[0].body, 'Hi {FIRST_NAME},\n\nI\'ve got a few creators in the {APP_CATEGORY} space.\n\nWant me to send over the 2 I\'d start with?', 'paragraphs kept, not one bullet per line');
  assert.equal(v.emails[0].variants[1].body, 'Hi {FIRST_NAME},\n\nTen creators drove 2.39 million views.\n\nWant me to send it over?');
  assert.equal(v.questions, 1);
});

test('HQ screen, an old card already in Airtable (Issue "x", list + ladder + tips + copy in Checked) reads the same way, Email 1 grouped', () => {
  const OLD_LADDER = { label: 'Goal: as many as possible (proven audience); the client\'s inboxes can send ~7,000 leads in a campaign run', flag: 'The TAM can\'t supply more: 545 leads, short of the 7,000 goal' };
  const checked = [
    `List: 545 leads (106 direct, 439 generic; 545 good, 804 risky emails). QA passed. Sheet: ${SHEET}`,
    OLD_LADDER.label, LADDER.note, `⚠️ ${OLD_LADDER.flag}`, `💡 ${LADDER.lowYield}`, '',
    '*Email 1 · Variant 1 (A - 2 creators for {COMPANY} (tests offer))*', 'Subject: creators', 'Hi {FIRST_NAME},', '', 'I\'ve got a few creators.', '', 'Want me to send over the 2?', '',
    '*Email 1 · Variant 2 (B - The MSM campaign breakdown (tests solution angle))*', 'Subject: creators', 'Hi {FIRST_NAME},', '', 'Ten creators drove 2.39 million views.', '',
    '*Email 2* (same thread) · Clarify that we are an agency', 'Just a bit more on what I meant.', '', 'We\'re an agency.', '',
    '*Variables the list is enriched with:*', '{APP_CATEGORY} = The type of app (if not found: "mobile app")', '',
    'Questions for you: Is the MSM result approved? · Can they turn around a shortlist?',
  ].join('\n');
  const v = web.approval2View('x', checked, 'Campaign recA, Lead List recB. Plan 6, copy round 1.')!;
  assert.equal(v.leads, '545 leads ready (106 direct, 439 generic), all verified Good');
  assert.equal(v.sheet, SHEET);
  assert.equal(v.shortfall, '⚠️ Short of goal by 6,455.', 'an old card cannot show the market was used up: never "this market only has"');
  assert.equal(v.goal, 'Goal 7,000 = what the client\'s inboxes can send in one run');
  assert.deepEqual(v.emails.map((e: any) => [e.head, (e.variants ?? []).map((x: any) => [x.label, x.subject])]), [['Email 1', [['Variant A · tests offer', 'creators'], ['Variant B · tests solution angle', 'creators']]], ['Email 2 · same thread', []]], 'old per-variant blocks are grouped into one Email 1');
  assert.equal(v.emails[0].variants[0].body, 'Hi {FIRST_NAME},\n\nI\'ve got a few creators.\n\nWant me to send over the 2?');
  assert.ok(!v.team.some((l: string) => l === 'x' || /note \(Scribe\): x/.test(l)), 'the "x" Issue is dropped');
  assert.ok(!v.team.some((l: string) => GARBAGE.test(l)), 'the ladder lines and tips are dropped');
  assert.ok(v.team.includes('Email 2 purpose: Clarify that we are an agency'));
  assert.ok(v.team.includes('Copy question: Can they turn around a shortlist?'));
  assert.equal(v.questions, 2);
  assert.equal(web.approval2View('x', 'No emails here.\nJust lines.'), null, 'a card without email blocks keeps the normal view');
});

test('Any card: Issue / Checked as short bullets; an email inside (Subject + body) is one readable block, never a bullet per line', () => {
  const segs = web.cardSegments('Prospect: Jo at Acme\nThey asked for pricing.\n\nSubject: quick question\n\nHi Jo,\n\nHere are the prices.\n\nBest\n⚠️ Check the price list first');
  assert.deepEqual(segs.map((s: any) => s.kind), ['bullets', 'email', 'bullets']);
  assert.deepEqual((segs[1] as any).email, { head: '', subject: 'quick question', body: 'Hi Jo,\n\nHere are the prices.\n\nBest' });
  assert.equal(web.cardSegments('Bounce 5% at 30% progress\n12 bounced of 300 contacted').length, 1, 'no email: one bullet run');
  const cole = web.cardSegments('*Follow-up draft (edit and send yourself):*\n*Subject:* Next steps\n\nHi Sam,\n\nGreat call.');
  assert.deepEqual((cole[0] as any).email, { head: 'Follow-up draft (edit and send yourself):', subject: 'Next steps', body: 'Hi Sam,\n\nGreat call.' });
  assert.deepEqual([web.BULLETS_COLLAPSE, web.BULLETS_SHOWN], [8, 6], 'a list over 8 bullets shows 6, then "Show N more"');
});

const BRIEF = 'Top off the best performer. Same offer.';
const visible = (a: { issue: string; checked: string }) => [a.issue, a.checked].join('\n').split('\n').filter((l) => l.trim());

test('Approval 1 = the campaign thesis (Alex 2026-11-30: "your plan tells me nothing"): take · what we learned (replies) · thesis · who · opportunity · offer + market · success · list', () => {
  const p: PlanT = { ...PLAN, numbers: NUMBERS,
    learned: ['6 of 10 interested replies came from app studios; game studios asked for case studies', 'No\'s were timing ("budget is set for Q1") and "we already have an agency"', 'Heads of UA answered; founders mostly did not'],
    thesis_why: 'Top up: app studios are where the interest is, and ~29,000 lookalikes are left',
    who_plain: 'heads of user acquisition at mid-size app studios who already buy installs; the CFO is the likely blocker',
    opportunity: 'paid installs keep getting dearer, so studios are testing creators before Q1 budgets lock',
    offer_why: 'a free shortlist is low risk and specific to their app; we did it for My Singing Monsters: 2.39M views',
    success: '~1 interested per 400 emails (this client: 1 per 393) and a meeting per ~2,900, because it is the same audience', take: 'App studios are where the interest is; this keeps the proof they asked about.' };
  const a = approvalText(p, { good: 81, bad: 19, fitRate: '81%', summary: 'Mostly game studios', sheet: SHEET, tam: 31854 }, { client: 'Acme Media', brief: BRIEF, requirements: [{ key: 'meta_pixel', label: 'Meta pixel', hard: false, status: 'pending' }] });
  assert.deepEqual(a.issue.split('\n'), [
    "Atlas's take: App studios are where the interest is; this keeps the proof they asked about.",
    'What we learned:', '- 6 of 10 interested replies came from app studios; game studios asked for case studies', '- No\'s were timing ("budget is set for Q1") and "we already have an agency"', '- Heads of UA answered; founders mostly did not',
    'Campaign thesis: Top up: app studios are where the interest is, and ~29,000 lookalikes are left',
    "Who we're going after: heads of user acquisition at mid-size app studios who already buy installs; the CFO is the likely blocker",
    'Market opportunity: paid installs keep getting dearer, so studios are testing creators before Q1 budgets lock',
    'Offer: Two hand-picked creators for their app, free shortlist. Why: a free shortlist is low risk and specific to their app; we did it for My Singing Monsters: 2.39M views',
    'Market: ~31,854 companies',
    'What success looks like: ~1 interested per 400 emails (this client: 1 per 393) and a meeting per ~2,900, because it is the same audience',
    "What we'll test:", '- offer: 2 creators for {COMPANY}', '- solution angle: The campaign breakdown',
    "List: 28,700 leads = what this market has (~31,854 companies x 0.9 leads each); the client's sending inboxes could not be read, so the market is the goal",
  ]);
  assert.doesNotMatch(a.issue, /^(?:Move|Who|Proof|List goal|Angle [AB]|Signals checked):/m, 'no filter-dump labels on the card');
  assert.doesNotMatch(a.issue + a.checked, /÷|Yield:|leads\/company|Structure:|Dream outcome|Your brief|Client results|Where we're going|inboxes can/, 'brief echo, results, SOP reasoning: details only');
  for (const x of [`Your brief: ${BRIEF}`, 'Move: top off', 'Client results: 1 interested per 393', 'Who to contact: Founders, heads of marketing and UA', 'ICP (the filters): US/UK mobile app', 'Requirements: Meta pixel: counted per company before contacts', 'Angle A: 2 creators for {COMPANY} (tests offer)', 'How the list is sized: '])
    assert.ok(a.details.includes(x), x);
  // An older plan (no thesis fields): what exists, never an UNKNOWN wall; a lead-maxing client; a first campaign says so.
  const old = approvalText({ ...PLAN, numbers: NUMBERS, why_move: 'The best performer so far (client 1 interested per 393 emails; agency 1 per 601). Lookalikes next.' }, { good: 81, bad: 19, fitRate: '0.81', summary: '', sheet: '' }, { client: 'Twenty West' }, undefined, true);
  assert.deepEqual(old.issue.split('\n').slice(1, 5), ['What we learned: Past campaigns: 1 interested per 393 emails vs agency 1 per 601; 1 meeting per 2,900 emails vs agency 1 per 3,400', 'Campaign thesis: Top up: The best performer so far',
    "Who we're going after: US/UK mobile app and game studios, $10M+, talking to Founders, heads of marketing and UA", 'Market opportunity: Paid UA is expensive; they want cheaper installs']);
  assert.ok(old.issue.split('\n').includes('What success looks like: ~1 interested per 393 emails again (agency 1 per 601), then 1 meeting per ~2,900 emails'));
  assert.equal(old.issue.split('\n').at(-1), 'List: as many leads as the market gives (lead-maxing client)');
  assert.doesNotMatch(old.issue, /UNKNOWN/);
  assert.match(old.fix, /^✅ = build the list \(as many leads as the market gives, first pull/);
  const first = approvalText({ ...PLAN, move: 'first_campaign', questions_for_alex: ['Which result can we quote for fintech?'] }, { good: 81, bad: 19, fitRate: '0.81', summary: '', sheet: '' }, { client: 'Acme Media' });
  assert.equal(first.issue.split('\n')[1], 'What we learned: first campaign for Acme Media, nothing to learn from yet');
  assert.equal(first.issue.split('\n')[2], 'Campaign thesis: First campaign: Interested replies came from sports brands');
  assert.equal(first.checked, 'First 100 companies: 81 fit, 19 not (81%, Good)\n\nQuestions for you:\n- Which result can we quote for fintech?', 'an Airtable fraction shows as a percent');
  assert.ok(visible(a).length <= 18, `${visible(a).length} visible lines`);
});

test('Comparables are apples to apples (Alex 2026-11-30): same industry words = strong; same family = weak (said so); otherwise never used', () => {
  assert.equal(similarity('[Human Marketing] US marketing agencies', '[Juice Digital] US marketing agencies, 11-50')?.match, 'strong');
  assert.deepEqual(similarity('[Cartel] US med spas', '[Acme] Texas roofers'), { match: 'weak', why: 'both local services, a different industry' });
  assert.equal(similarity('[Cartel] Vocational & career schools', '[X] Addiction rehabs and treatment centers'), null, 'vocational schools → rehabs is not comparable');
  const all = [
    { id: 'c1', name: '[Juice Digital] US marketing agencies', client: 'recJuice', sent: 4000, interested: 10, replies: 40, meetings: 2, progress: 1, status: 'Completed', canNewOffer: true },
    { id: 'c2', name: '[Roof Co] Texas roofers', client: 'recRoof', sent: 3000, interested: 5, replies: 20, meetings: 1, progress: 1, status: 'Completed', canNewOffer: true },
    { id: 'c3', name: '[Human] Old agency test', client: 'recHuman', sent: 3000, interested: 5, replies: 20, meetings: 1, progress: 1, status: 'Completed', canNewOffer: true },
  ];
  assert.deepEqual(similarCampaigns('Human Marketing: US marketing agencies', all, 'recHuman').map((c) => [c.name, c.match]), [['[Juice Digital] US marketing agencies', 'strong']], 'own campaigns and other families are left out');
});

test('What we learned comes from ALL the replies: counts by kind and campaign, what interested and not-interested people said', () => {
  const rs = [
    { status: 'Interested', company: 'Pocket Worlds', campaign: '[GMG] Apps', text: 'Can you send the MSM case study?' },
    { status: 'Meeting Booked', company: 'Tilting Point', campaign: '[GMG] Apps', text: 'Tuesday works.' },
    { status: 'Not Interested', company: 'Acme Games', campaign: '[GMG] Games', text: 'We already have an agency.' },
    { status: 'Objection', company: 'Zynga-ish', campaign: '[GMG] Games', text: 'Budget is set for Q1.' },
    { status: 'Out of Office', company: 'X', campaign: '[GMG] Apps', text: 'Back Monday.' },
  ];
  const d = replyDigest(rs);
  assert.match(d, /^Replies on record: 5 \(interested 2, not interested \/ objections 2, other 1\)\./);
  assert.match(d, /- \[GMG\] Apps: 2 of 3\n- \[GMG\] Games: 0 of 2/);
  assert.match(d, /What interested people said:\n- \[Interested\] Pocket Worlds \(\[GMG\] Apps\): Can you send the MSM case study\?/);
  assert.match(d, /What not-interested people said[^\n]*\n- \[Not Interested\] Acme Games/);
  assert.doesNotMatch(d.split('What not-interested')[0], /already have an agency/, '"Not Interested" is never counted as interested');
  assert.equal(replyDigest([]), 'Replies on record: none yet.');
});

test('Approval 1, no stale filler: the offer and the proof are searched for; "none found" names exactly where it looked (in the full plan)', () => {
  const stale = { ...PLAN, offer: undefined, proof: 'UNKNOWN: ask Alex for proof' };
  const found = approvalText(stale, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '' }, { offer: { text: 'Free creator shortlist', source: 'client onboarding: Cold Traffic Offer' }, proof: { text: '781 interested leads in 5 months', source: 'client website: https://tw.example/case' } });
  assert.ok(found.issue.split('\n').includes('Offer: Free creator shortlist. Proof: 781 interested leads in 5 months'), found.issue);
  assert.ok(found.details.includes('Offer: Free creator shortlist (client onboarding: Cold Traffic Offer)'));
  assert.ok(found.details.includes('Proof: 781 interested leads in 5 months (client website: https://tw.example/case)'));
  const none = approvalText(stale, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '' }, { proofLooked: ['past approved copy (none)', 'portal documents (0)', 'website (https://tw.example, could not be read)'] });
  assert.ok(none.issue.split('\n').includes('Offer: none found yet (where Atlas looked is in the details)'));
  assert.ok(none.details.includes('Offer: NONE FOUND. Looked in: the plan, the client\'s onboarding offer fields (Cold Traffic Offer, Front End Offer(s)), past approved campaigns'));
  assert.ok(none.details.includes('Proof: NONE FOUND. Looked in: past approved copy (none), portal documents (0), website (https://tw.example, could not be read)'));
  assert.doesNotMatch(found.issue + none.issue, /not written on this plan|ask Alex for proof|planned before/);
  // Result-like lines on a client's site (a number with an outcome unit), never cookie or contact lines.
  assert.deepEqual(proofCandidates('## https://tw.example/\nWe help brands grow.\nWe booked 312 meetings for a SaaS client in 90 days.\n© 2026 all rights reserved 100%\nCall us 555 1234'), ['We booked 312 meetings for a SaaS client in 90 days.']);
});

test('HQ screen, approval 1: a new card shows the plan as is; an old wall-of-text card keeps the facts and moves the rest to the team details', () => {
  const a = approvalText({ ...PLAN, numbers: NUMBERS }, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: SHEET }, { client: 'Acme Media', brief: BRIEF });
  assert.equal(web.isApproval1({ action: 'Approve Campaign Plan', title: a.title }), true);
  const v = web.approval1View(a.issue, a.checked, a.details);
  // The thesis card: Atlas's take apart (shown on top), the thesis sections as the plan.
  assert.equal(v.take, 'It should work because it is lookalikes of the companies that already replied in US/UK Mobile Apps & Games, with proof "2.39M views and 28,560 clicks from ten creators".');
  assert.equal(v.plan, a.issue.split('\n').slice(1).join('\n')); assert.equal(v.checked, a.checked);
  assert.ok(v.team.includes(`Your brief: ${BRIEF}`));
  // The live Cartel card (before tonight): brief echo + results in the Issue, Move / Why + 15 bullets in Checked.
  const oldIssue = [`Your brief: ${BRIEF}`, 'Results so far: 6 campaigns', ...Array.from({ length: 12 }, (_, i) => `Campaign ${i + 1}: 1 interested per ${300 + i} emails`),
    'Market: US vocational and career schools', 'Offer: Free enrollment audit', 'Proof: 40 enrollments (client file)', 'List goal: as many as possible (proven audience) · first pull 2,700 companies', 'Angle A (tests offer): Audit', 'Angle B (tests pain point): Empty seats'].join('\n');
  const oldChecked = ['Move: top off', 'Why:', ...Array.from({ length: 15 }, (_, i) => `- reason ${i + 1}`), '', `First 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}`, '', 'Questions for you:', '- Is the 40 enrollments result approved?'].join('\n');
  const o = web.approval1View(oldIssue, oldChecked, 'Lead List recB, Campaign recC. Plan 9.');
  assert.deepEqual(o.plan.split('\n'), ['Market: US vocational and career schools', 'Offer: Free enrollment audit', 'Proof: 40 enrollments (client file)', 'List goal: as many as possible (proven audience) · first pull 2,700 companies', 'Angle A: Audit (tests offer)', 'Angle B: Empty seats (tests pain point)'], 'old angle lines get a short label');
  assert.equal(o.checked, `First 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}\nQuestions for you:\n- Is the 40 enrollments result approved?`);
  assert.ok(o.team.includes(`Your brief: ${BRIEF}`) && o.team.includes('Move: top off') && o.team.includes('- reason 15') && o.team.at(-1) === 'Lead List recB, Campaign recC. Plan 9.');
  // A "Where we're going" card posted earlier tonight still shows as the plan.
  assert.equal(web.approval1View('Where we\'re going: Next Acme campaign\nWho: x', '', '').plan, 'Where we\'re going: Next Acme campaign\nWho: x');
});

test('Scout checks the targeting is real: the signals a brief names, against the filters and the free count; the list\'s own tech stack wins; never assumed', async () => {
  const specs = signalsFromText('DTC brands with active Meta ads and 1,000+ reviews on Shopify');
  assert.deepEqual(specs.map((s) => [s.key, s.label]), [['meta_pixel', 'Meta pixel'], ['shopify', 'Shopify'], ['reviews', '1,000+ reviews']]);
  assert.deepEqual(signalsFromText('US roofing companies, 11-50 staff'), [], 'no signal named: no line');
  const counts: Record<string, unknown>[] = [];
  const count = async (f: Record<string, unknown>) => { counts.push(f); return 6200; };
  const r = await checkSignals(specs, { country: ['US'], phrase_match: ['dtc'] }, 10_000, count);
  assert.deepEqual(r, [
    { key: 'meta_pixel', label: 'Meta pixel', status: 'found', pct: 62, of: 'market' },
    { key: 'shopify', label: 'Shopify', status: 'found', pct: 62, of: 'market' },
    { key: 'reviews', label: '1,000+ reviews', status: 'not_checked' }]);
  assert.deepEqual(counts.map((f) => f.tech_stack), [['facebook.com'], ['shopify.com']], 'one free count per checkable signal, with its vendor domain');
  assert.deepEqual((await checkSignals(specs.slice(0, 1), { tech_stack: ['connect.facebook.net'] }, 10_000, count))[0].status, 'required', 'the filters already demand it');
  assert.deepEqual((await checkSignals(specs.slice(0, 1), { country: ['US'] }, null, count))[0], { key: 'meta_pixel', label: 'Meta pixel', status: 'unknown', why: 'the market could not be counted' });
  // The list's own companies (their stored DiscoLike tech stack) win over the market count.
  const own = mergeSignals(specs, r, [{ tech_stack: ['facebook.com', 'stripe.com'] }, { tech_stack: 'connect.facebook.net,shopify.com' }, { tech_stack: [] }, { name: 'no tech data' }]);
  assert.deepEqual(own.map((x) => [x.status, x.pct ?? null, x.of ?? null]), [['found', 67, 'list'], ['found', 33, 'list'], ['not_checked', null, null]]);
  assert.equal(signalsLine(own), 'Signals checked: Meta pixel: found on 67% · Shopify: found on 33% · 1,000+ reviews: not checked (no data source for it)');
  assert.equal(signalsLine(mergeSignals(specs.slice(0, 1), null, [])), 'Signals checked: Meta pixel: UNKNOWN (no tech stack data from DiscoLike yet)', 'not checked = UNKNOWN on the card, never assumed');
  assert.equal(signalsLine([]), '');
});

test('Scribe\'s style blends Nick Abraham (simple) and Mitchell Keller (in depth), cites the repo sources, keeps the observation opener', () => {
  assert.match(STYLE_BLEND, /Nick Abraham \(very simple\) and Mitchell Keller \(in-depth\)/);
  assert.match(STYLE_BLEND, /drive-notion-extra\.md D44 and D54/);
  assert.match(STYLE_BLEND, /playbook\.md 1b/);
  assert.match(STYLE_BLEND, /noticed you're running Meta ads for/);
});

// ---------- cards-refresh: open approval 1 / 2 cards rebuilt with the same builders (dry run vs --yes) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

test('cards-refresh: dry run changes nothing; --yes rewrites Issue / Checked / Details of open cards only (and Agent Scribe → Atlas), never Status or the decided fields', { skip }, async () => {
  await db.query('TRUNCATE campaign_plans RESTART IDENTITY CASCADE');
  const ws = 'recWsRefresh00001';
  const OLD1 = { [DF.title]: `Approve campaign plan: ${PLAN.campaign_name}`, [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.action]: 'Approve Campaign Plan', [DF.issue]: 'Where we\'re going: x\nOffer: not written on this plan (planned before 2026-11-30)', [DF.checked]: 'Move: top off\nWhy: …', [DF.fix]: 'FIX1', [DF.details]: 'old', [DF.slackTs]: '1.2' };
  const OLD2 = { [DF.title]: `Approve copy + list: ${PLAN.campaign_name}`, [DF.agent]: 'Scribe', [DF.status]: 'New', [DF.action]: 'Approve Campaign Copy', [DF.issue]: `545 leads ready (106 direct, 439 generic), all verified Good · Sheet: ${SHEET}\n⚠️ Short of the 7,000 goal: this market only has 545.`, [DF.checked]: 'old copy', [DF.fix]: 'FIX2', [DF.details]: 'old' };
  const DONE = { [DF.title]: 'Approve campaign plan: done', [DF.status]: 'Approved', [DF.action]: 'Approve Campaign Plan', [DF.issue]: 'Client: Old', [DF.checked]: 'old', [DF.details]: 'old', [DF.decidedBy]: 'Alex', [DF.decidedAt]: '2026-11-29T10:00:00Z' };
  const SIZE = { [DF.title]: 'Expand to 9,000 companies?', [DF.status]: 'Waiting', [DF.action]: 'Approve List Size', [DF.issue]: 'size card', [DF.checked]: '', [DF.details]: '' };
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [DECISIONS]: { recDec1Refresh000: { ...OLD1 }, recDec2Refresh000: { ...OLD2 }, recDec3Refresh000: { ...DONE }, recDec4Refresh000: { ...SIZE } },
    [LEAD_LISTS]: {
      recLL1Refresh0000: { [F.companyGood]: 81, [F.companyBad]: 19, [F.companyFitRate]: 0.81, [F.sheetLink]: SHEET, [F.tamCheck]: JSON.stringify({ status: 'complete', count: 31854, signals: [{ key: 'meta_pixel', label: 'Meta pixel', status: 'found', pct: 61, of: 'market' }] }) },
      recLL2Refresh0000: { [F.sourceCount]: 2533, [F.companyGood]: 2493, [F.companyFitRate]: 0.984, [F.contactGood]: 1500, [F.contactBad]: 400, [F.verifyGood]: 545, [F.verifyRisky]: 804, [F.verifyBad]: 120, [F.finalDirect]: 106, [F.finalGeneric]: 439, [F.leads]: 545, [F.sheetLink]: SHEET, [F.tamCheck]: JSON.stringify({ status: 'complete', count: 31854 }) },
    },
    // The client's onboarding offer field: the offer when the plan has none (round 3).
    tblcjRBGJEWh5KgOt: { [ws]: { fldWAdvAzoPxqW0Ut: 'Two hand-picked creators, free shortlist' } },
  };
  const ins = `INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, decision_rec, decision2_rec, plan, copy, copy_round, ladder, brief) VALUES ($1,$2,'Acme Media',$3,$4,'recCampRefresh001',$5,$6,$7,$8,1,$9,$10)`;
  // Plan 1: the stale live card (no offer, proof UNKNOWN) of a brief that names "active Meta ads".
  await db.query(ins, ['r:1', ws, 'approval1', 'recLL1Refresh0000', 'recDec1Refresh000', null, JSON.stringify({ ...PLAN, offer: undefined, proof: 'UNKNOWN: ask Alex for proof', numbers: NUMBERS }), null, null, 'Apps with active Meta ads']);
  // Plan 2: an older copy card whose ladder still says the inboxes' 7,000.
  await db.query(ins, ['r:2', ws, 'approval2', 'recLL2Refresh0000', 'recDec4Refresh000', 'recDec2Refresh000', JSON.stringify(PLAN), JSON.stringify(COPY), JSON.stringify({ ...LADDER, type: 'max', goalLeads: 7000, capacity: 7000, why: undefined }), null]);
  await db.query(ins, ['r:3', ws, 'expand', 'recLL1Refresh0000', 'recDec3Refresh000', null, JSON.stringify(PLAN), null, null, null]);
  // Past approved copy of this client: its claim is proof for plan 1 (searched before "UNKNOWN").
  await db.query(ins, ['r:4', ws, 'client_approved', 'recLL1Refresh0000', null, null, JSON.stringify(PLAN), JSON.stringify({ ...COPY, claims: [{ claim: '2.39M views from ten creators', source: 'client file: Monster Game case study' }] }), null, null]);
  // The last expand of list 2: the similarity search stopped, the filter search was not used up.
  await db.query(`INSERT INTO jobs (kind, record_id, status, dry_run, result) VALUES ('leadlist.expand', 'recLL2Refresh0000', 'succeeded', false, $1)`, [JSON.stringify({ stoppedBecause: 'exhausted', marketExhausted: false, list: { total: 2533 }, filterSearch: { matching: 31854 } })]);
  const at = memAirtable(tables);
  const before = JSON.stringify(tables[DECISIONS]);

  const dry = await refreshCards(db, at, {}, { write: false, site: false });
  assert.deepEqual(dry.map((x) => [x.plan, x.kind, x.result]), [[1, 'approval 1', 'would update'], [2, 'approval 2', 'would update'], [3, 'approval 1', 'skipped']]);
  assert.equal(JSON.stringify(tables[DECISIONS]), before, 'dry run: nothing written');
  assert.ok(!at.calls.some((c) => c.startsWith('update')), 'dry run: no update call');
  assert.match(dry[0].after!.issue, /^Atlas's take: .*\nWhat we learned: Past campaigns: 1 interested per 393 emails vs agency 1 per 601/);

  // --yes: the older plan gets its campaign thesis fields from the planner's model (one call; faked here), then the card.
  const asked: string[] = [];
  const thesisWriter = async (input: string) => { asked.push(input); return { who_plain: 'heads of UA at app studios that already buy installs; the CFO is the blocker', opportunity: 'installs keep getting dearer before Q1 budgets lock', success: '~1 interested per 400 emails, a meeting per ~2,900' }; };
  const done = await refreshCards(db, at, {}, { write: true, site: false, thesisWriter });
  assert.equal(asked.length, 1, 'one call for the one open plan card without a thesis');
  assert.match(asked[0], /The plan:\n/);
  assert.deepEqual(done.map((x) => x.result), ['updated', 'updated', 'skipped']);
  const d1 = tables[DECISIONS].recDec1Refresh000, d2 = tables[DECISIONS].recDec2Refresh000;
  const l1 = String(d1[DF.issue]).split('\n');
  assert.ok(l1.includes("Who we're going after: heads of UA at app studios that already buy installs; the CFO is the blocker"), 'the thesis fields the refresh filled');
  assert.ok(l1.includes('Market opportunity: installs keep getting dearer before Q1 budgets lock'));
  assert.ok(l1.includes('Offer: Two hand-picked creators, free shortlist. Proof: 2.39M views from ten creators'), l1.find((l) => l.startsWith('Offer')));
  assert.ok(l1.includes('Market: ~31,854 companies'));
  assert.ok(l1.includes('What success looks like: ~1 interested per 400 emails, a meeting per ~2,900'));
  // No inboxes on record for this client and no goal_why: the market estimate, said plainly; never the plan's own 2,000 (Alex 2026-12-02).
  assert.ok(l1.includes("List: 28,700 leads = what this market has (~31,854 companies x 0.9 leads each); the client's sending inboxes could not be read, so the market is the goal"));
  assert.match(String(d1[DF.details]), /Requirements: Meta pixel: counted per company before contacts \(not a filter; nobody is cut for it\)/, 'only real requirements (Alex 2026-12-02): a soft signal is counted, not a filter');
  assert.match(String(d1[DF.details]), /Offer: Two hand-picked creators, free shortlist \(client onboarding: Cold Traffic Offer\)/);
  assert.equal((await db.query('SELECT plan FROM campaign_plans WHERE id=1')).rows[0].plan.who_plain, 'heads of UA at app studios that already buy installs; the CFO is the blocker', 'kept on the plan: no card is posted twice');
  assert.match(String(d1[DF.checked]), /^First 100 companies: 81 fit, 19 not \(81%, Good\) · Sheet: /);
  assert.match(String(d1[DF.details]), /Lead List recLL1Refresh0000, Campaign recCampRefresh001\. Plan 1\.$/);
  const l2 = String(d2[DF.issue]).split('\n');
  assert.match(l2[0], /^Atlas's take: It should work because/, 'every open approval 2 card has a take');
  // The plan-11 case (Alex 2026-12-02): an old plan with no sizing and no inboxes on record is judged against the market
  // estimate (TAM x the list's measured yield), the same number on every line; never the plan's own number.
  assert.deepEqual(l2.slice(1, 6), ['Market: ~31,854 matching companies (Check TAM: the filters alone, counted without the lookalike search)', ...FUNNEL.slice(0, 3), `Final leads: 545 (106 direct · 439 generic) · goal 6,854 (what the market has) · 0.22 per company · Low · Sheet: ${SHEET}`]);
  assert.equal(l2[6], "Goal 6,854 = what this market has (~31,854 companies x 0.22 leads each); the client's sending inboxes could not be read, so the market is the goal", 'the old 7,000 inbox goal is judged against today\'s rules');
  assert.match(l2[7], /^⚠️ Short of goal by 6,309\. 2,533 of ~31,854 matching companies pulled; more can be pulled\.$/);
  assert.equal((await db.query('SELECT ladder FROM campaign_plans WHERE id=2')).rows[0].ladder.goalLeads, 6854, 'cards-refresh --yes: the ladder takes the card\'s goal');
  assert.equal(d2[DF.checked], copyBlocks(COPY, ['offer', 'solution angle']));
  assert.match(String(d2[DF.details]), /Plan 2, copy round 1\.$/);
  assert.equal(d2[DF.agent], 'Atlas', 'campaign cards come from Atlas (org chart, 2026-11-30)');
  for (const [d, old] of [[d1, OLD1], [d2, OLD2]] as const) for (const k of [DF.status, DF.title, DF.fix, DF.action, DF.slackTs, DF.decidedBy, DF.decidedAt, DF.result]) assert.equal(d[k], (old as Record<string, unknown>)[k], `field ${k} untouched`);
  assert.equal(d1[DF.agent], 'Atlas');
  assert.deepEqual(tables[DECISIONS].recDec3Refresh000, DONE, 'a decided card is never touched');
  assert.deepEqual(tables[DECISIONS].recDec4Refresh000, SIZE, 'a list-size card on the same decision_rec is not a plan card');
  assert.deepEqual((await refreshCards(db, at, {}, { write: false, site: false })).map((x) => x.result), ['same', 'same', 'skipped'], 'a second run finds nothing to change');
});

test('Offer and proof search order; list actuals per client and per industry feed later plans', { skip }, async () => {
  await db.query('TRUNCATE campaign_plans RESTART IDENTITY CASCADE');
  await db.query('TRUNCATE list_actuals');
  const ws = 'recWsFacts0000001';
  const at = memAirtable({ tblcjRBGJEWh5KgOt: { [ws]: {} } });
  assert.equal(await offerFor(db, at, { id: 1, ws_rec: ws, plan: { offer: 'From the plan' } }).then((x) => x?.source), 'plan');
  assert.equal(await offerFor(db, at, { id: 1, ws_rec: ws, plan: {} }), null, 'nothing anywhere: null (the card says where it looked)');
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, plan) VALUES ('f:1', $1, 'Acme', 'client_approved', $2)`, [ws, JSON.stringify({ ...PLAN, offer: 'Free audit of 10 listings' })]);
  assert.deepEqual(await offerFor(db, at, { id: 99, ws_rec: ws, plan: { offer: 'NONE FOUND' } }), { text: 'Free audit of 10 listings', source: `last approved campaign: ${PLAN.campaign_name}` });
  const site = { 'https://acme.example/': '<p>We booked 312 meetings for a SaaS client in 90 days.</p>' };
  const fetchImpl = (async (u: string) => ((site as Record<string, string>)[u] ? new Response((site as Record<string, string>)[u], { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 }))) as unknown as typeof fetch;
  const at2 = memAirtable({ tbl5nmzPUcNEBSWxH: { recSet0000000001: { 'Workspace Record ID': ws, 'Company URL': 'https://acme.example/' } } });
  const p = await proofFor(db, at2, { id: 99, ws_rec: ws }, { fetchImpl });
  assert.deepEqual(p.found, { text: 'We booked 312 meetings for a SaaS client in 90 days.', source: 'client website: https://acme.example/' }, JSON.stringify(p));
  assert.deepEqual(p.looked.slice(0, 2), ['past approved copy (none)', 'portal documents (0)']);
  await recordListActuals(db, { plan_id: 1, ws_rec: ws, client: 'Acme', market: 'US Vocational Schools', audience: 'other_b2b', tam: 3100, companies: 2900, usable: 2400, leads: 2650, goal: 3000, lead_max: false });
  await recordListActuals(db, { plan_id: 2, ws_rec: 'recWsOther0000001', client: 'Other', market: 'US Trade Schools', audience: 'other_b2b', tam: 2200, companies: 2000, usable: 1800, leads: 1500, goal: 2000, lead_max: false });
  const h = await listHistory(db, ws, 'other_b2b');
  assert.deepEqual(h, { client: ['Acme · US Vocational Schools: TAM ~3,100, 2,400 usable → 2,650 final leads (1.1 per company), goal 3,000'], industry: ['Other · US Trade Schools: TAM ~2,200, 1,800 usable → 1,500 final leads (0.83 per company), goal 2,000'] });
  assert.equal(actualLine({ client: 'TW', market: 'DTC', tam: null, usable: null, leads: 9000, goal: null, lead_max: true }), 'TW · DTC: TAM UNKNOWN, 9,000 final leads, goal as many as possible');
});

test('Scribe reads the client\'s own website for proof (homepage + case-study pages, same site), never throws', async () => {
  assert.equal(htmlText('<html><style>x{}</style><h1>Acme</h1><p>We grew Foo 88%.</p><script>bad()</script></html>'), 'Acme\nWe grew Foo 88%.');
  assert.deepEqual(proofLinks('<a href="/case-studies/foo">x</a><a href="https://other.com/case">y</a><a href="/about">z</a>', 'https://acme.example/'), ['https://acme.example/case-studies/foo']);
  const pages: Record<string, string> = { 'https://acme.example/': '<p>Home</p><a href="/results">Results</a>', 'https://acme.example/results': '<p>Foo: 2.39M views</p>' };
  const fake = (async (u: string) => (pages[u] ? new Response(pages[u], { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 }))) as unknown as typeof fetch;
  const t = await clientSiteText('https://acme.example/', fake);
  assert.match(t, /## https:\/\/acme\.example\/\nHome/);
  assert.match(t, /## https:\/\/acme\.example\/results\nFoo: 2\.39M views/);
  assert.equal(await clientSiteText('', fake), '');
  assert.equal(await clientSiteText('https://down.example/', (async () => { throw new Error('down'); }) as unknown as typeof fetch), '');
});
