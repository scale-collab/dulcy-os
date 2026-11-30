// Decision cards Alex can read (2026-11-30, his live test of approval 2: the Issue showed "x" and the Checked was one
// long bullet list mixing list numbers, yield math, provider tips and the copy split one bullet per line; "I want to
// see what the scripts are and how many leads we have. That's basically it."; then "hard cold facts for each thing,
// properly spaced", "no garbage lines"). Engine card text (approval 1 and 2) and the HQ screen's parser
// (hq/web/src/cardText.ts, pure, loaded as it ships), on a new card and on an old card already in Airtable.
// Then (2026-11-30 evening, "a little too literal"): approval 2 shows the list funnel with percentages and a Good / OK /
// Low score per line, the goal says where it comes from, the shortfall never says the market "only has" N unless the
// market is really used up; approval 1 says where we're going in ~12 lines; cards-refresh rewrites open cards.
// Fake data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { approval2Text, approvalText, funnelLines, goalLine, leadsLine, listFacts, refreshCards, score, shortfallLine, NORMS, type ListFacts, type PlanT } from '../src/agents/campaignPlan.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { memAirtable } from './fakes/airtableMem.js';
import { clientSiteText, copyBlocks, copyNote, htmlText, proofLinks, type CopyT } from '../src/agents/scribe.js';
import type { LadderState } from '../src/leadlist/ladder.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const web: any = await import(new URL('../../../hq/web/src/cardText.ts', import.meta.url).href);

const PLAN: PlanT = {
  move: 'top_off', why_move: 'Interested replies came from sports brands.', campaign_name: '[Acme Media] US/UK Mobile Apps & Games - DiscoLike (Creator Shortlist)',
  icp: 'US/UK mobile app and game studios, $10M+, 11-200 staff', targeting: 'x', persona: 'Founders, heads of marketing and UA', pain: 'Paid UA is expensive', dream_outcome: 'Cheaper installs',
  proof: '2.39M views and 28,560 clicks from ten creators (client file: Monster Game case study)', offer: 'Two hand-picked creators for their app, free shortlist', structure: 'Offer → Proof → CTA',
  angles: [{ name: '2 creators for {COMPANY}', tests: 'offer', hypothesis: 'h1' }, { name: 'The campaign breakdown', tests: 'solution angle', hypothesis: 'h2' }],
  objections_to_preempt: [], lead_goal: 10000, questions_for_alex: [],
};
const COPY: CopyT = {
  email1: [
    { angle: 'A - 2 creators for {COMPANY} (tests offer)', subject: 'creators', body: 'Hi {FIRST_NAME},\n\nI\'ve got a few creators in the {APP_CATEGORY} space.\n\nWant me to send over the 2 I\'d start with?' },
    { angle: 'B - The breakdown (tests solution angle)', subject: 'creators', body: 'Hi {FIRST_NAME},\n\nTen creators drove 2.39 million views.\n\nWant me to send it over?' },
  ],
  followups: [
    { step: 2, purpose: 'Clarify we are an agency', thread_reply: true, subject: '', body: 'Just a bit more on what I meant.\n\nWe\'re an agency.' },
    { step: 3, purpose: 'Easy later option', thread_reply: false, subject: 'later', body: 'In case now isn\'t the time.' },
  ],
  custom_variables: [{ name: 'APP_CATEGORY', find: 'the type of app', fallback: 'mobile app' }], claims: [],
  questions_for_alex: ['The Monster Game result (2.39M views): not in the client file and not found on their site (acme.example)'],
  notes: 'x',
};
/** The ladder of a list that ran out of market: 545 leads against the client's 7,000 capacity. */
const LADDER: LadderState = {
  type: 'max', goalLeads: 7000, capacity: 7000, tam: 2500, label: 'Goal: as many as possible (proven audience); the client\'s inboxes can send ~7,000 leads in a campaign run',
  target: 2493, rungs: [], approvedTo: 30000, ended: 'tam', flag: 'The TAM can\'t supply more: 545 leads, short of the 7,000 goal',
  note: 'Measured 0.2 leads/company on 2,493 companies → 545 leads; DiscoLike has no more matching companies (TAM used up), so the list ends here',
  lowYield: 'Yield is low (0.2 leads/company). It could go up if you tick "Use LeadMagic Fallback" (LeadMagic credits, 1 per email found); or set "relevance": "max_coverage" (DiscoLike bills per contact record, ~$0.002 each).',
};
const SHEET = 'https://docs.google.com/spreadsheets/d/fakeSheet000/edit#gid=1';
/** The GMG-like list: the similarity search stopped at 2,533 of ~31,854 matching companies (not the market). */
const MARKET = { exhausted: null, pulled: 2533, matching: 31854 };
const LIST: ListFacts = { leads: 545, direct: 106, generic: 439, good: 545, risky: 804, bad: 120, companies: 2533, usable: 2493, companyRate: '0.984', contactsUsable: 1500, contactsCut: 400, contactRate: '0.79', sheet: SHEET, ladder: LADDER, market: MARKET };
const GARBAGE = /LeadMagic|max_coverage|\$0\.002|leads\/company|TAM used up|Measured|DiscoLike bills|credits|only has/;
const FUNNEL = [
  'Companies: 2,533 found → 2,493 usable (98%) · Good',
  'Contacts: 1,900 found → 1,500 usable (79%) · OK',
  'Emails verified: 545 good (37%) · 804 risky · 120 bad · Low',
  `Final leads: 545 (106 direct · 439 generic) · 0.22 per company · Low · Sheet: ${SHEET}`,
];

test('Approval 2: the Issue is the funnel with % and a score per line, where the goal comes from, one honest shortfall line', () => {
  const a = approval2Text(PLAN, COPY, null, LIST, 'portal');
  assert.deepEqual(a.issue.split('\n'), [...FUNNEL, 'Goal 7,000 = what the client\'s inboxes can send in one run',
    '⚠️ Short of goal by 6,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.']);
  assert.notEqual(a.issue.trim(), 'x');
  assert.doesNotMatch(a.details, /Scribe's note: x/, 'a note that says nothing is dropped');
  assert.match(a.details, /^Scores vs the agency's normal: companies usable Good 80%\+, OK 70%\+/m, 'the score ranges are in the team details');
  assert.equal(copyNote('x'), ''); assert.equal(copyNote('Tests offer vs solution, same proof.'), 'Tests offer vs solution, same proof.');
  assert.doesNotMatch(a.issue + a.checked + a.details, GARBAGE, 'no yield math, provider tips, costs or "only has" anywhere on the card');
  assert.equal(leadsLine({ ...LIST, good: 500 }), `545 leads ready (106 direct, 439 generic), 500 verified Good · Sheet: ${SHEET}`);
  assert.match(leadsLine(undefined), /^Leads: UNKNOWN/);
});

test('Funnel scores: compared with the engine\'s own gates (usable 80/70%, verify good 60/40%, leads per company 0.9/0.5)', () => {
  assert.deepEqual([score(80, NORMS.companyUsable), score(75, NORMS.companyUsable), score(69, NORMS.companyUsable)], ['Good', 'OK', 'Low']);
  assert.deepEqual([score(80, NORMS.contactUsable), score(70, NORMS.contactUsable), score(50, NORMS.contactUsable)], ['Good', 'OK', 'Low']);
  assert.deepEqual([score(60, NORMS.verifyGood), score(40, NORMS.verifyGood), score(39, NORMS.verifyGood)], ['Good', 'OK', 'Low']);
  assert.deepEqual([score(0.9, NORMS.leadsPerCompany), score(0.5, NORMS.leadsPerCompany), score(0.49, NORMS.leadsPerCompany)], ['Good', 'OK', 'Low']);
  const good = funnelLines({ ...LIST, leads: 2400, direct: 2000, generic: 400, good: 2400, risky: 600, bad: 100, contactsUsable: 3400, contactsCut: 600 });
  assert.deepEqual(good.slice(1), ['Contacts: 4,000 found → 3,400 usable (85%) · Good', 'Emails verified: 2,400 good (77%) · 600 risky · 100 bad · Good', `Final leads: 2,400 (2,000 direct · 400 generic) · 0.96 per company · Good · Sheet: ${SHEET}`]);
  // Read from the Lead List record (field ids from airtable/bridge.ts F): Airtable percent fields hand back fractions.
  const rec = { [F.sourceCount]: 2533, [F.companyGood]: 2493, [F.companyFitRate]: 0.984, [F.contactGood]: 1500, [F.contactBad]: 400, [F.contactFitRate]: 0.79,
    [F.verifyGood]: 545, [F.verifyRisky]: 804, [F.verifyBad]: 120, [F.finalDirect]: 106, [F.finalGeneric]: 439, [F.leads]: 545, [F.sheetLink]: SHEET };
  assert.deepEqual(funnelLines(listFacts(rec, LADDER)), FUNNEL);
  assert.deepEqual(funnelLines(listFacts({}, null)), ['Companies: UNKNOWN', 'Contacts: UNKNOWN', 'Emails verified: 0 good · 0 risky · UNKNOWN bad', 'Final leads: 0 (0 direct · 0 generic)'], 'empty fields = UNKNOWN, never a made-up %');
  assert.deepEqual(funnelLines(listFacts({ [F.companyGood]: 90, [F.companyFitRate]: 0.9, [F.contactGood]: 300, [F.contactFitRate]: 0.75 }, null)).slice(0, 2),
    ['Companies: 90 usable (90%) · Good', 'Contacts: 300 usable (75%) · OK'], 'a missing count uses the rate field');
});

test('Goal and shortfall: the goal says where it comes from; "the market is used up" only when the expand said so', () => {
  assert.equal(goalLine(LADDER), 'Goal 7,000 = what the client\'s inboxes can send in one run');
  assert.equal(goalLine({ ...LADDER, capacity: 1200, goalLeads: 2000 }), 'Goal 2,000 = the minimum for any campaign (the client\'s inboxes can send ~1,200 in one run)');
  assert.equal(goalLine({ ...LADDER, capacity: null, goalLeads: null }), 'Goal: as many as possible (proven audience); the client\'s inbox capacity is UNKNOWN, so the market size decides');
  assert.equal(goalLine({ ...LADDER, type: 'test', capacity: null, goalLeads: 2000 }), 'Goal 2,000+ = the minimum for a new industry test');
  assert.equal(goalLine({ ...LADDER, type: 'test', capacity: null, goalLeads: 5000 }), 'Goal 5,000+ = the size in the plan (new industry test)');
  assert.equal(goalLine(null), '');
  assert.equal(shortfallLine({ ...LADDER, ended: 'goal' }, 7200, MARKET), '', 'goal reached: no line');
  assert.equal(shortfallLine(LADDER, 545, { exhausted: true, pulled: 2533, matching: 2540 }), '⚠️ Short of goal by 6,455: the market is used up (2,533 of ~2,540 matching companies pulled).');
  assert.equal(shortfallLine(LADDER, 545, { exhausted: false, pulled: 2533, matching: 31854 }), '⚠️ Short of goal by 6,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.');
  assert.equal(shortfallLine(LADDER, 545, null), '⚠️ Short of goal by 6,455.', 'ended "tam" on an older expand result (no marketExhausted): never "this market only has"');
  assert.equal(shortfallLine({ ...LADDER, ended: 'declined' }, 545), '⚠️ Short of goal by 6,455: you said no to a bigger list.');
  assert.equal(shortfallLine({ ...LADDER, ended: undefined }, 545, MARKET), 'List still growing: 545 of 7,000 so far.');
});

test('Approval 2: the copy is one block per email (head, Subject, the body with its paragraphs); the rest is details for the team', () => {
  const a = approval2Text(PLAN, COPY, { left: ['Email 3: 80 words'] }, LIST, 'portal');
  assert.equal(a.checked, copyBlocks(COPY, ['offer', 'solution angle']));
  assert.match(a.checked, /^\*Email 1 · Variant A · tests offer\*\nSubject: creators\n\nHi \{FIRST_NAME\},\n\nI've got a few creators/);
  assert.match(a.checked, /\n\n\*Email 1 · Variant B · tests solution angle\*\nSubject: creators\n\n/);
  assert.match(a.checked, /\n\n\*Email 2 · same thread\*\nJust a bit more on what I meant\.\n\nWe're an agency\./, 'a thread reply has no subject');
  assert.match(a.checked, /\n\n\*Email 3\*\nSubject: later\n\nIn case now/);
  assert.doesNotMatch(a.checked, /purpose|Clarify we are|Variables|APP_CATEGORY\} =|Question|QA passed|Goal:/, 'only the emails');
  for (const x of ['Email 2 purpose: Clarify we are an agency', '{APP_CATEGORY} = the type of app (if not found: "mobile app")', '⚠️ Still flagged: Email 3: 80 words', 'Question from Scribe: The Monster Game result (2.39M views): not in the client file and not found on their site (acme.example)'])
    assert.ok(a.details.split('\n').includes(x), x);
});

test('HQ screen, new card: the funnel (text + score) + sheet link + goal + shortfall + 4 email blocks; team details collapsed apart', () => {
  const a = approval2Text(PLAN, COPY, null, LIST, 'portal');
  assert.equal(web.isApproval2({ action: 'Approve Campaign Copy', title: a.title }), true);
  const v = web.approval2View(a.issue, a.checked, a.details)!;
  assert.deepEqual(v.funnel, [
    { label: 'Companies', text: '2,533 found → 2,493 usable (98%)', score: 'Good' },
    { label: 'Contacts', text: '1,900 found → 1,500 usable (79%)', score: 'OK' },
    { label: 'Emails verified', text: '545 good (37%) · 804 risky · 120 bad', score: 'Low' },
    { label: 'Final leads', text: '545 (106 direct · 439 generic) · 0.22 per company', score: 'Low' },
  ]);
  assert.equal(v.leads, '');
  assert.equal(v.sheet, SHEET);
  assert.equal(v.goal, 'Goal 7,000 = what the client\'s inboxes can send in one run');
  assert.equal(v.shortfall, '⚠️ Short of goal by 6,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.');
  // A card posted earlier today ("545 leads ready … · Sheet" + "this market only has 545") reads honestly too.
  const today = web.approval2View(`545 leads ready (106 direct, 439 generic), all verified Good · Sheet: ${SHEET}\n⚠️ Short of the 7,000 goal: this market only has 545.`, a.checked)!;
  assert.deepEqual([today.leads, today.sheet, today.shortfall, today.funnel.length], ['545 leads ready (106 direct, 439 generic), all verified Good', SHEET, '⚠️ Short of goal by 6,455.', 0]);
  assert.deepEqual(v.emails.map((e: any) => [e.head, e.subject]), [['Email 1 · Variant A · tests offer', 'creators'], ['Email 1 · Variant B · tests solution angle', 'creators'], ['Email 2 · same thread', null], ['Email 3', 'later']]);
  assert.equal(v.emails[0].body, 'Hi {FIRST_NAME},\n\nI\'ve got a few creators in the {APP_CATEGORY} space.\n\nWant me to send over the 2 I\'d start with?', 'paragraphs kept, not one bullet per line');
  assert.equal(v.questions, 1);
});

test('HQ screen, an old card already in Airtable (Issue "x", list + ladder + tips + copy in Checked) reads the same way', () => {
  const checked = [
    `List: 545 leads (106 direct, 439 generic; 545 good, 804 risky emails). QA passed. Sheet: ${SHEET}`,
    LADDER.label, LADDER.note, `⚠️ ${LADDER.flag}`, `💡 ${LADDER.lowYield}`, '',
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
  assert.deepEqual(v.emails.map((e: any) => [e.head, e.subject]), [['Email 1 · Variant A · tests offer', 'creators'], ['Email 1 · Variant B · tests solution angle', 'creators'], ['Email 2 · same thread', null]]);
  assert.equal(v.emails[0].body, 'Hi {FIRST_NAME},\n\nI\'ve got a few creators.\n\nWant me to send over the 2?');
  assert.ok(!v.team.some((l: string) => l === 'x' || /Scribe's note: x/.test(l)), 'the "x" Issue is dropped');
  assert.ok(!v.team.some((l: string) => GARBAGE.test(l)), 'the ladder lines and tips are dropped');
  assert.ok(v.team.includes('Email 2 purpose: Clarify that we are an agency'));
  assert.ok(v.team.includes('Question from Scribe: Can they turn around a shortlist?'));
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

const NUMBERS = ['1 interested per 393 emails (agency: 1 per 601)', '1 meeting per 2,900 emails (agency: 1 per 3,400)', '12% of replies interested (target 15%)'];
const BRIEF = 'Top off the best performer. Same offer.';
const visible = (a: { issue: string; checked: string }) => [a.issue, a.checked].join('\n').split('\n').filter((l) => l.trim());

test('Approval 1: where we\'re going · who · offer · proof · why this market (3 bullets) · list goal with its source · 2 angles; ≤12 lines, the rest in details', () => {
  const p = { ...PLAN, numbers: NUMBERS, why_move: 'Interested replies came from sports brands (client: 1 interested per 393 emails; 1 meeting per 2,900 emails). Lookalikes next.' };
  const a = approvalText(p, { good: 81, bad: 19, fitRate: '81%', summary: 'Mostly game studios', sheet: SHEET }, { client: 'Acme Media', brief: BRIEF }, undefined, 7000);
  assert.deepEqual(a.issue.split('\n'), [
    'Where we\'re going: Next Acme Media campaign: more US/UK Mobile Apps & Games (lookalikes of the companies that replied), the audience that works',
    'Who: US/UK mobile app and game studios, $10M+, 11-200 staff',
    'Offer: Two hand-picked creators for their app, free shortlist', 'Proof: 2.39M views and 28,560 clicks from ten creators (client file: Monster Game case study)',
    'Why this market:', '- 1 interested per 393 emails vs agency 1 per 601', '- 1 meeting per 2,900 emails vs agency 1 per 3,400', '- Interested replies came from sports brands',
    'List goal: 7,000 = what the client\'s inboxes can send in one run',
    'Angle A: 2 creators for {COMPANY} (tests offer)', 'Angle B: The campaign breakdown (tests solution angle)',
  ]);
  assert.equal(a.checked, `First 100 companies: 81 fit, 19 not (81%, Good) · Sheet: ${SHEET}`);
  assert.ok(visible(a).length <= 12, `${visible(a).length} visible lines`);
  assert.doesNotMatch(a.issue + a.checked, /÷|Yield:|leads\/company|Structure:|Dream outcome|Your brief|Move:|Client results|Founders/, 'brief echo, results, SOP reasoning, persona: details only');
  for (const x of [`Your brief: ${BRIEF}`, 'Move: top off', 'Client results: 1 interested per 393', 'Who to contact: Founders, heads of marketing and UA', 'The full plan:\nMove: top off', 'How the list is sized: '])
    assert.ok(a.details.includes(x), x);
  // The planner's own line and bullets win; a test goal says it is the minimum; questions stay visible.
  const t = approvalText({ ...p, move: 'new_vertical', lead_goal: 2000, destination: 'Next Acme campaign: Fintech apps, a new market for the same shortlist offer', why_market: ['Games are used up: 2,533 of 2,540 pulled', 'Fintech apps buy creators too', 'third', 'a fourth is dropped'], questions_for_alex: ['Which fintech result can we quote?'] },
    { good: 81, bad: 19, fitRate: '0.81', summary: '', sheet: '' });
  assert.deepEqual(t.issue.split('\n').filter((l) => /^(Where|- |List goal)/.test(l)), ['Where we\'re going: Next Acme campaign: Fintech apps, a new market for the same shortlist offer', '- Games are used up: 2,533 of 2,540 pulled', '- Fintech apps buy creators too', '- third', 'List goal: 2,000+ = the minimum for a new industry test']);
  assert.equal(t.checked, 'First 100 companies: 81 fit, 19 not (81%, Good)\n\nQuestions for you:\n- Which fintech result can we quote?', 'an Airtable fraction shows as a percent');
  assert.equal(visible(t).length, 14, '12 + a blocking question stays on the card');
});

test('HQ screen, approval 1: a new card shows the plan as is; an old wall-of-text card keeps the facts and moves the rest to the team details', () => {
  const a = approvalText({ ...PLAN, numbers: NUMBERS }, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: SHEET }, { client: 'Acme Media', brief: BRIEF }, undefined, 7000);
  assert.equal(web.isApproval1({ action: 'Approve Campaign Plan', title: a.title }), true);
  const v = web.approval1View(a.issue, a.checked, a.details);
  assert.equal(v.plan, a.issue); assert.equal(v.checked, a.checked);
  assert.ok(v.team.includes(`Your brief: ${BRIEF}`));
  // The live Cartel card (before tonight): brief echo + results in the Issue, Move / Why + 15 bullets in Checked.
  const oldIssue = [`Your brief: ${BRIEF}`, 'Results so far: 6 campaigns', ...Array.from({ length: 12 }, (_, i) => `Campaign ${i + 1}: 1 interested per ${300 + i} emails`),
    'Market: US vocational and career schools', 'Offer: Free enrollment audit', 'Proof: 40 enrollments (client file)', 'List goal: as many as possible (proven audience) · first pull 2,700 companies', 'Angle A (tests offer): Audit', 'Angle B (tests pain point): Empty seats'].join('\n');
  const oldChecked = ['Move: top off', 'Why:', ...Array.from({ length: 15 }, (_, i) => `- reason ${i + 1}`), '', `First 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}`, '', 'Questions for you:', '- Is the 40 enrollments result approved?'].join('\n');
  const o = web.approval1View(oldIssue, oldChecked, 'Lead List recB, Campaign recC. Plan 9.');
  assert.deepEqual(o.plan.split('\n'), ['Market: US vocational and career schools', 'Offer: Free enrollment audit', 'Proof: 40 enrollments (client file)', 'List goal: as many as possible (proven audience) · first pull 2,700 companies', 'Angle A: Audit (tests offer)', 'Angle B: Empty seats (tests pain point)'], 'old angle lines get a short label');
  assert.equal(o.checked, `First 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}\nQuestions for you:\n- Is the 40 enrollments result approved?`);
  assert.ok(o.team.includes(`Your brief: ${BRIEF}`) && o.team.includes('Move: top off') && o.team.includes('- reason 15') && o.team.at(-1) === 'Lead List recB, Campaign recC. Plan 9.');
});

// ---------- cards-refresh: open approval 1 / 2 cards rebuilt with the same builders (dry run vs --yes) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

test('cards-refresh: dry run changes nothing; --yes rewrites Issue / Checked / Details of open cards only, never Status or the decided fields', { skip }, async () => {
  await db.query('TRUNCATE campaign_plans RESTART IDENTITY CASCADE');
  const ws = 'recWsRefresh00001';
  const OLD1 = { [DF.title]: `Approve campaign plan: ${PLAN.campaign_name}`, [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.action]: 'Approve Campaign Plan', [DF.issue]: 'Your brief: x\nResults so far: …', [DF.checked]: 'Move: top off\nWhy: …', [DF.fix]: 'FIX1', [DF.details]: 'old', [DF.slackTs]: '1.2' };
  const OLD2 = { [DF.title]: `Approve copy + list: ${PLAN.campaign_name}`, [DF.agent]: 'Scribe', [DF.status]: 'New', [DF.action]: 'Approve Campaign Copy', [DF.issue]: `545 leads ready (106 direct, 439 generic), all verified Good · Sheet: ${SHEET}\n⚠️ Short of the 7,000 goal: this market only has 545.`, [DF.checked]: 'old copy', [DF.fix]: 'FIX2', [DF.details]: 'old' };
  const DONE = { [DF.title]: 'Approve campaign plan: done', [DF.status]: 'Approved', [DF.action]: 'Approve Campaign Plan', [DF.issue]: 'Client: Old', [DF.checked]: 'old', [DF.details]: 'old', [DF.decidedBy]: 'Alex', [DF.decidedAt]: '2026-11-29T10:00:00Z' };
  const SIZE = { [DF.title]: 'Expand to 9,000 companies?', [DF.status]: 'Waiting', [DF.action]: 'Approve List Size', [DF.issue]: 'size card', [DF.checked]: '', [DF.details]: '' };
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [DECISIONS]: { recDec1Refresh000: { ...OLD1 }, recDec2Refresh000: { ...OLD2 }, recDec3Refresh000: { ...DONE }, recDec4Refresh000: { ...SIZE } },
    [LEAD_LISTS]: {
      recLL1Refresh0000: { [F.companyGood]: 81, [F.companyBad]: 19, [F.companyFitRate]: 0.81, [F.sheetLink]: SHEET },
      recLL2Refresh0000: { [F.sourceCount]: 2533, [F.companyGood]: 2493, [F.companyFitRate]: 0.984, [F.contactGood]: 1500, [F.contactBad]: 400, [F.verifyGood]: 545, [F.verifyRisky]: 804, [F.verifyBad]: 120, [F.finalDirect]: 106, [F.finalGeneric]: 439, [F.leads]: 545, [F.sheetLink]: SHEET },
    },
    // The client's connected inboxes: 1,500 cold emails a day x 14 days / 3 steps = 7,000 leads a run.
    tblMSOBJ0wMgxSg4l: { recAccRefresh0001: { flduDcGap2GSsqUia: [ws], fldBP1gljUUM44JMk: 1500, email_status: 'connected' } },
  };
  const ins = `INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, decision_rec, decision2_rec, plan, copy, copy_round, ladder) VALUES ($1,$2,'Acme Media',$3,$4,'recCampRefresh001',$5,$6,$7,$8,1,$9)`;
  await db.query(ins, ['r:1', ws, 'approval1', 'recLL1Refresh0000', 'recDec1Refresh000', null, JSON.stringify({ ...PLAN, numbers: NUMBERS }), null, null]);
  await db.query(ins, ['r:2', ws, 'approval2', 'recLL2Refresh0000', 'recDec4Refresh000', 'recDec2Refresh000', JSON.stringify(PLAN), JSON.stringify(COPY), JSON.stringify(LADDER)]);
  await db.query(ins, ['r:3', ws, 'expand', 'recLL1Refresh0000', 'recDec3Refresh000', null, JSON.stringify(PLAN), null, null]);
  // The last expand of list 2: the similarity search stopped, the filter search was not used up.
  await db.query(`INSERT INTO jobs (kind, record_id, status, dry_run, result) VALUES ('leadlist.expand', 'recLL2Refresh0000', 'succeeded', false, $1)`, [JSON.stringify({ stoppedBecause: 'exhausted', marketExhausted: false, list: { total: 2533 }, filterSearch: { matching: 31854 } })]);
  const at = memAirtable(tables);
  const before = JSON.stringify(tables[DECISIONS]);

  const dry = await refreshCards(db, at, {}, { write: false });
  assert.deepEqual(dry.map((x) => [x.plan, x.kind, x.result]), [[1, 'approval 1', 'would update'], [2, 'approval 2', 'would update'], [3, 'approval 1', 'skipped']]);
  assert.equal(JSON.stringify(tables[DECISIONS]), before, 'dry run: nothing written');
  assert.ok(!at.calls.some((c) => c.startsWith('update')), 'dry run: no update call');
  assert.match(dry[0].after!.issue, /^Where we're going: Next Acme Media campaign: more US\/UK Mobile Apps & Games/);
  assert.match(dry[0].after!.issue, /\nList goal: 7,000 = what the client's inboxes can send in one run\n/);

  const done = await refreshCards(db, at, {}, { write: true });
  assert.deepEqual(done.map((x) => x.result), ['updated', 'updated', 'skipped']);
  const d1 = tables[DECISIONS].recDec1Refresh000, d2 = tables[DECISIONS].recDec2Refresh000;
  assert.match(String(d1[DF.issue]), /^Where we're going: /);
  assert.match(String(d1[DF.checked]), /^First 100 companies: 81 fit, 19 not \(81%, Good\) · Sheet: /);
  assert.match(String(d1[DF.details]), /Lead List recLL1Refresh0000, Campaign recCampRefresh001\. Plan 1\.$/);
  assert.deepEqual(String(d2[DF.issue]).split('\n'), [...FUNNEL, 'Goal 7,000 = what the client\'s inboxes can send in one run', '⚠️ Short of goal by 6,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.']);
  assert.equal(d2[DF.checked], copyBlocks(COPY, ['offer', 'solution angle']));
  assert.match(String(d2[DF.details]), /Plan 2, copy round 1\.$/);
  for (const [d, old] of [[d1, OLD1], [d2, OLD2]] as const) for (const k of [DF.status, DF.title, DF.fix, DF.action, DF.agent, DF.slackTs, DF.decidedBy, DF.decidedAt, DF.result]) assert.equal(d[k], (old as Record<string, unknown>)[k], `field ${k} untouched`);
  assert.deepEqual(tables[DECISIONS].recDec3Refresh000, DONE, 'a decided card is never touched');
  assert.deepEqual(tables[DECISIONS].recDec4Refresh000, SIZE, 'a list-size card on the same decision_rec is not a plan card');
  assert.deepEqual((await refreshCards(db, at, {}, { write: false })).map((x) => x.result), ['same', 'same', 'skipped'], 'a second run finds nothing to change');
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
