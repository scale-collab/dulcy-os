// Decision cards Alex can read (2026-11-30, his live test of approval 2: the Issue showed "x" and the Checked was one
// long bullet list mixing list numbers, yield math, provider tips and the copy split one bullet per line; "I want to
// see what the scripts are and how many leads we have. That's basically it."; then "hard cold facts for each thing,
// properly spaced", "no garbage lines"). Engine card text (approval 1 and 2) and the HQ screen's parser
// (hq/web/src/cardText.ts, pure, loaded as it ships), on a new card and on an old card already in Airtable.
// Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approval2Text, approvalText, leadsLine, shortfallLine, type PlanT } from '../src/agents/campaignPlan.js';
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
const LIST = { leads: 545, direct: 106, generic: 439, good: 545, risky: 804, sheet: SHEET, ladder: LADDER };
const GARBAGE = /LeadMagic|max_coverage|\$0\.002|leads\/company|TAM used up|Measured|DiscoLike bills|credits/;

test('Approval 2: the Issue is the leads and one shortfall line, never Scribe\'s own note ("x" was on the card)', () => {
  const a = approval2Text(PLAN, COPY, null, LIST, 'portal');
  assert.deepEqual(a.issue.split('\n'), [`545 leads ready (106 direct, 439 generic), all verified Good · Sheet: ${SHEET}`, '⚠️ Short of the 7,000 goal: this market only has 545.']);
  assert.notEqual(a.issue.trim(), 'x');
  assert.doesNotMatch(a.details, /Scribe's note: x/, 'a note that says nothing is dropped');
  assert.equal(copyNote('x'), ''); assert.equal(copyNote('Tests offer vs solution, same proof.'), 'Tests offer vs solution, same proof.');
  assert.doesNotMatch(a.issue + a.checked + a.details, GARBAGE, 'no yield math, provider tips or costs anywhere on the card');
  assert.equal(shortfallLine({ ...LADDER, ended: 'goal' }, 7200), '', 'goal reached: no line');
  assert.equal(shortfallLine({ ...LADDER, ended: 'declined' }, 545), '⚠️ Short of the 7,000 goal: you said no to a bigger list, so it stays at 545.');
  assert.equal(leadsLine({ ...LIST, good: 500 }), `545 leads ready (106 direct, 439 generic), 500 verified Good · Sheet: ${SHEET}`);
  assert.match(leadsLine(undefined), /^Leads: UNKNOWN/);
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

test('HQ screen, new card: leads + sheet link + shortfall + 4 email blocks; team details collapsed apart', () => {
  const a = approval2Text(PLAN, COPY, null, LIST, 'portal');
  assert.equal(web.isApproval2({ action: 'Approve Campaign Copy', title: a.title }), true);
  const v = web.approval2View(a.issue, a.checked, a.details)!;
  assert.equal(v.leads, '545 leads ready (106 direct, 439 generic), all verified Good');
  assert.equal(v.sheet, SHEET);
  assert.equal(v.shortfall, '⚠️ Short of the 7,000 goal: this market only has 545.');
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
  assert.equal(v.shortfall, '⚠️ Short of the 7,000 goal: this market only has 545.');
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

test('Approval 1: one fact per line (client, market, who, offer, proof with its source, list goal, 2 angles); sections below', () => {
  const a = approvalText(PLAN, { good: 81, bad: 19, fitRate: '81%', summary: 'Mostly game studios', sheet: SHEET }, { client: 'Acme Media' });
  assert.deepEqual(a.issue.split('\n'), [
    'Client: Acme Media', 'Market: US/UK mobile app and game studios, $10M+, 11-200 staff', 'Who: Founders, heads of marketing and UA',
    'Offer: Two hand-picked creators for their app, free shortlist', 'Proof: 2.39M views and 28,560 clicks from ten creators (client file: Monster Game case study)',
    'List goal: as many as possible (proven audience) · first pull 2,700 companies', 'Angle A (tests offer): 2 creators for {COMPANY}', 'Angle B (tests solution angle): The campaign breakdown',
  ]);
  assert.match(a.checked, /^Move: top off\nWhy: Interested replies came from sports brands\.\n\nFirst 100 companies: 81 fit, 19 not \(81%\) · Sheet: /);
  assert.doesNotMatch(a.issue + a.checked, /÷|Yield:|leads\/company|Structure:|Dream outcome/, 'the yield math and the full thesis are in the details only');
  assert.match(a.details, /The full plan:\nMove: top off/);
  assert.match(a.details, /How the list is sized: /);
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
