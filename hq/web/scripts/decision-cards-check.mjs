// Browser check for readable Decision cards (Alex 2026-11-30): approval 2 shows the leads, one shortfall line and
// the emails as blocks (an old card already in Airtable too: Issue "x", tips and ladder lines in Checked); approval 1
// shows one fact per line; long lists collapse. 2026-11-30 evening: approval 2 shows the funnel (% + Good/OK/Low), the
// goal and its source, an honest shortfall; approval 1 says where we are going (an old wall-of-text card too).
// 2026-11-30 late: approval 1 is the campaign thesis (before/after screenshots: approval1-before-*.png, approval1-after-*.png).
// Desktop and iPhone 13, deviceScaleFactor 1.
// The real HQ bundle (built: `npm run build`, served by `vite preview`), every /hq/api call answered here.
//   (cd hq/web && npm run build && npx vite preview --port 5184 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5184 SHOTS=/tmp/shots node hq/web/scripts/decision-cards-check.mjs
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5184';
const SHOTS = process.env.SHOTS ?? '';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const SHEET = 'https://docs.google.com/spreadsheets/d/fakeSheet000/edit#gid=1';
const OLD_CHECKED = [
  `List: 545 leads (106 direct, 439 generic; 545 good, 804 risky emails). QA passed. Sheet: ${SHEET}`,
  "Goal: as many as possible (proven audience); the client's inboxes can send ~7,000 leads in a campaign run",
  'Measured 0.2 leads/company on 2,493 companies → 545 leads; DiscoLike has no more matching companies (TAM used up), so the list ends here',
  "⚠️ The TAM can't supply more: 545 leads, short of the 7,000 goal",
  '💡 Yield is low (0.2 leads/company). It could go up if you tick "Use LeadMagic Fallback" on the Lead List (LeadMagic credits, 1 per email found, inside the engine\'s LeadMagic caps); or set "relevance": "max_coverage" in Contact Filters JSON (DiscoLike bills per contact record, ~$0.002 each). Neither is switched on by itself.',
  '',
  '*Email 1 · Variant 1 (A - 2 creators for {COMPANY} (tests offer))*', 'Subject: creators', 'Hi {FIRST_NAME},', '', "I've got a few creators in the {APP_CATEGORY} space I'd look at first for {COMPANY}.", '',
  'We ran a creator campaign for My Singing Monsters that drove 2.39 million views and 28,560 clicks from ten creators.', '', "Want me to send over the 2 I'd start with?", '',
  '*Email 1 · Variant 2 (B - The MSM campaign breakdown (tests solution angle))*', 'Subject: creators', 'Hi {FIRST_NAME},', '', 'Ten creators drove 2.39 million views and 28,560 clicks for My Singing Monsters in a campaign we ran.', '', 'Want me to send it over?', '',
  '*Email 2* (same thread) · Clarify that Scroll Stop is an agency (so no PR or application forms)', 'Just a bit more on what I meant.', '', "We're an agency that runs managed creator campaigns, not creators looking to be featured.", '', 'Do you handle creator partnerships at {COMPANY}, or should this go to someone else?', '',
  "*Email 3* (same thread) · Lowest friction: give an easy 'later' option", "In case now isn't the time for new creator work.", '', 'Want me to send it here for later?', '',
  '*Variables the list is enriched with:*', '{APP_CATEGORY} = The type of mobile app or game the company makes (if not found: "mobile app")', '',
  'Questions for you: The only proof in this sequence is My Singing Monsters (2.39M views, 28,560 clicks, ten creators). Can you confirm it is approved? · Can Scroll Stop turn around a 2-creator shortlist?',
].join('\n');
const card = (over) => ({ id: 'recD0000000000001', title: 'Approve copy + list: [GLOBALMEDIAGROUP LTD] US/UK Mobile Apps & Games, $10M+, 11-200 Empl, Lookalikes of Interested - DiscoLike (MSM Creator Shortlist)', agent: 'Scribe', client: 'GLOBALMEDIAGROUP LTD', pile: 'Campaigns', status: 'Waiting', isReply: false, canEdit: false,
  issue: 'x', checked: OLD_CHECKED, fix: '✅ = send to the client portal for approval (auto-approves after 48 business hours). ❌ = Scribe waits for your notes.', details: 'Campaign recPWE9Gs7IBFbP1v, Lead List recrDyCWeW4DvP2tu. Plan 6, copy round 1.', action: 'Approve Campaign Copy', created: '2026-11-30T20:34:01Z', threadUrl: '', latestMessage: '', placeholders: [], feedback: [], agreed: null, ...over });
// The same copy as a new card (engine approval2Text, round 3 2026-11-30): Atlas's take, the market, the funnel with % and a
// score per line, the goal (2,000+ default), the shortfall, the signals Scout checked; Email 1 holds Variant A and B.
// Atlas's take (Alex 2026-11-30): why it will work + the success expected, never the counts below it.
const TAKE = 'Mobile apps is where their interest is (6 of 10 interested replies came from apps); this copy keeps the MSM proof Pocket Worlds asked about. I expect ~1 interested per 400 emails, better than the 1 per 601 agency average.';
const NEW_ISSUE = [`Atlas's take: ${TAKE}`, 'Market: ~31,854 matching companies (Check TAM)',
  'Companies: 2,533 found → 2,493 usable (98%) · Good', 'Contacts: 1,900 found → 1,500 usable (79%) · OK', 'Emails verified: 545 good (37%) · 804 risky · 120 bad · Low',
  `Final leads: 545 (106 direct · 439 generic) · goal 2,000 · 0.22 per company · Low · Sheet: ${SHEET}`, 'Goal 2,000 = what this market has (~3,100 companies x 0.5 leads each)',
  '⚠️ Short of goal by 1,455. 2,533 of ~31,854 matching companies pulled; more can be pulled.', 'Signals checked: Meta pixel: found on 92% · 1,000+ reviews: not checked (no data source for it)'].join('\n');
const NEW_CHECKED = ['*Email 1*', 'Variant A · tests offer', 'Subject: creators', '', 'Hi {FIRST_NAME},', '', "I've got a few creators in the {APP_CATEGORY} space I'd look at first for {COMPANY}.", '', "Want me to send over the 2 I'd start with?", '',
  'Variant B · tests solution angle', 'Subject: creators', '', 'Hi {FIRST_NAME},', '', 'Ten creators drove 2.39 million views and 28,560 clicks for My Singing Monsters in a campaign we ran.', '', 'Want me to send it over?', '',
  '*Email 2 · same thread*', 'Just a bit more on what I meant.', '', "We're an agency that runs managed creator campaigns.", '',
  '*Email 3 · same thread*', "In case now isn't the time for new creator work.", '', 'Want me to send it here for later?'].join('\n');
const copyNew = card({ id: 'recD0000000000004', agent: 'Atlas', issue: NEW_ISSUE, checked: NEW_CHECKED, fix: '✅ = send to the client portal for approval (auto-approves after 48 business hours). ❌ = I hold the copy for your notes and Scribe rewrites it.',
  details: "Email 2 purpose: Clarify that Scroll Stop is an agency\nCopy question: Can Scroll Stop turn around a 2-creator shortlist?\nScores: companies usable Good 80%+, OK 70%+\nCampaign recPWE9Gs7IBFbP1v, Lead List recrDyCWeW4DvP2tu. Plan 6, copy round 1." });
// Approval 1, new (engine approvalText, round 3 2026-11-30: "what did we learn", the move and why).
const plan1 = card({ id: 'recD0000000000002', title: 'Approve campaign plan: [Cartel] Vocational & Career Schools Lookalikes - DiscoLike (Enrollment)', agent: 'Atlas', client: 'Cartel', action: 'Approve Campaign Plan',
  issue: ['What we learned:', '- Vocational schools: 1 interested per 393 emails vs agency 1 per 601, the only campaign with a meeting', '- Owners replied, admissions staff did not',
    'Move: Top up: vocational schools still reply best and ~2,400 lookalikes are left', 'Who: US vocational and career schools, 11-200 staff', 'Market: ~3,100 matching companies (Check TAM)',
    'Offer: Free enrollment funnel audit', 'Proof: 40 enrollments in 60 days (client file: Trade school case study)', 'List goal: 3,000+ = vocational schools are a 2,000-4,000 market',
    'Angle A: Free funnel audit (tests offer)', 'Angle B: Empty seats (tests pain point)'].join('\n'),
  checked: `First 100 companies: 81 fit, 19 not (81%, Good) · Sheet: ${SHEET}`,
  fix: '✅ = build the list (3,000+ leads, first pull 7,200 companies) and Scribe writes the copy.\n❌ = stop here, nothing more is spent.',
  details: `Your brief: Top off the best performer.\n\nMove: top off\nWhy: The best performer so far.\nClient results: 1 interested per 393 emails (agency: 1 per 601)\n\nThe full plan:\nMove: top off\n\nHow the list is sized: …\nLead List recB, Campaign recC. Plan 9.` });
// Approval 1 AFTER (Alex 2026-11-30 late: "your plan tells me nothing"): the campaign thesis, a Twenty West-like card made by
// the engine's own builder (approvalText).
const planThesis = card({ id: 'recD0000000000006', title: 'Approve campaign plan: [Twenty West] US Accounting & Bookkeeping Firms, 10-50 Empl - DiscoLike (Client Capacity)', agent: 'Atlas', client: 'Twenty West', action: 'Approve Campaign Plan',
  issue: "Atlas's take: The firms that replied want capacity before tax season, and this offer shows them the hours they are losing.\nWhat we learned:\n- Managing partners answered; staff accountants did not\n- Interested replies asked about tax-season capacity; 5 of 12 came from 10-25 person firms\n- No's were \"we already have an outsourcing partner\" and \"after April 15\"\nLearned from: [Twenty West] CPA firms, Q3 (same industry, offer and buyer)\nCampaign thesis: Top up: the firms that replied are a clear pattern, and ~6,000 lookalikes are left\nWho we're going after: managing partners of 10-25 person firms who still do client work themselves; the operations manager is the likely blocker\nMarket opportunity: tax season starts in 6 weeks and partners already know they cannot take on more clients\nOffer: Free 15-minute capacity audit: where their team loses billable hours. Why: a 15-minute audit is low risk, specific to their firm, and shows the hours before they buy; we have done it before: 781 interested leads in 5 months\nMarket: ~14,200 companies\nWhat success looks like: ~1 interested per 400 emails (last time 1 per 412) and a meeting per ~2,600, because it is the same buyer before the same season\nWhat we'll test:\n- pain: tax-season overload vs turning away new clients\n- job titles: managing partners vs firm owners\n- segment: 10-25 staff vs 26-50 staff\nList: 1,100 leads = enough for 2 weeks across 4 campaigns",
  checked: "First 100 companies: 88 fit, 12 not (88%, Good) · Sheet: https://docs.google.com/spreadsheets/d/fakeSheet000/edit#gid=1", fix: "✅ = build the list (1,100 leads, first pull 2,700 companies) and Scribe writes the copy.\n❌ = stop here, nothing more is spent.", details: "Your brief: Top up the accounting firms before tax season.\n\nMove: top off. Why: At or near the agency average: top off with lookalikes of the firms that replied.\nClient results: 1 interested per 412 emails (agency: 1 per 601) · 1 meeting per 2,600 emails (agency: 1 per 3,400) · 18% of replies interested (target 15%)\nICP (the filters): US accounting and bookkeeping firms, 10-50 employees, $1-10M revenue\nWho to contact: Owners, managing partners\nMarket: ~14,200 matching companies (Check TAM)\nOffer: Free 15-minute capacity audit: where their team loses billable hours\nProof: 781 interested leads in 5 months (client website: twentywest.com/case-studies)\nAngle A: Capacity audit (tests offer): h\nAngle B: Tax-season burnout (tests pain point): h\n2 weeks of sending: 60 inboxes x 15/day x 14 days / 3 steps / 4 campaigns = 1,100 leads per campaign (the ideal, not a minimum)\n\nWhat the first 100 look like: Mostly 10-40 person CPA firms\n\nHow the list is sized: Companies: 1,100 leads ÷ est. 0.5 leads/company × 1.2 = 2,700 companies. Yield: est. 0.5 leads/company (other B2B (manufacturers, industrial, local services, …); estimate: a conservative estimate until a list in this audience measures it). Then the real yield is measured and only the shortfall is pulled, in one go (stops at the goal or when the market is used up)." });
// Approval 1, the live wall-of-text card (before tonight): brief echo + results in the Issue, Move / Why + 15 bullets in Checked.
const planOld = card({ id: 'recD0000000000005', title: plan1.title, agent: 'Atlas', client: 'Cartel', action: 'Approve Campaign Plan',
  issue: ['Your brief: Top off the best performer.', 'Results so far: 6 campaigns', ...Array.from({ length: 12 }, (_, i) => `Campaign ${i + 1}: 1 interested per ${300 + i * 7} emails`),
    'Market: US vocational and career schools', 'Offer: Free enrollment funnel audit', 'Proof: 40 enrollments in 60 days (client file)', 'List goal: as many as possible (proven audience) · first pull 9,400 companies', 'Angle A: Free funnel audit (tests offer)', 'Angle B: Empty seats (tests pain point)'].join('\n'),
  checked: ['Move: top off', 'Why:', ...Array.from({ length: 15 }, (_, i) => `- reason ${i + 1}`), '', `First 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}`].join('\n'),
  fix: plan1.fix, details: 'Lead List recB, Campaign recC. Plan 9.' });
const bounce = card({ id: 'recD0000000000003', title: 'Bounce 5.1% on Acme Roofers, PAUSED: one burned inbox', agent: 'Atlas', action: 'Remove Inboxes and Resume',
  issue: 'Paused by the engine\nBounce 5.1% at 30% progress (over 4% = pause and investigate)\n12 bounced of 236 contacted', checked: Array.from({ length: 9 }, (_, i) => `Inbox ${i + 1}: ${i * 2} bounces`).join('\n'), fix: 'Remove inbox 7 and resume.', details: '' });

async function open(device, cards) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname.replace('/hq/api', '');
    const ok = (body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/decisions') return ok({ piles: { Orchestrator: [], Campaigns: cards, Replies: [], Fixes: [], Sales: [], Money: [], Content: [] }, order: ['Orchestrator', 'Campaigns', 'Replies', 'Fixes', 'Sales', 'Money', 'Content'] });
    if (p === '/clients') return ok({ clients: [] });
    return ok({});
  });
  await page.addInitScript(() => { class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() { this.readyState = 2; } } window.EventSource = FakeES; });
  await page.goto(`${BASE}/hq/#/decisions/Campaigns`);
  await page.waitForTimeout(800);
  return { context, page, errors };
}
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  {
    const { context, page, errors } = await open(device, [card({})]);
    const body = await page.locator('main').innerText().catch(async () => page.locator('body').innerText());
    check(await page.getByTestId('copy-and-list').count() === 1, `${label}: approval 2 shows leads + copy`);
    check(/545 leads ready \(106 direct, 439 generic\), all verified Good/.test(await page.getByTestId('leads-line').innerText()), `${label}: the leads line`);
    check(await page.getByTestId('leads-line').getByRole('link', { name: 'Sheet' }).count() === 1, `${label}: the sheet is a link`);
    check((await page.getByTestId('shortfall').innerText()).trim() === '⚠️ Short of goal by 6,455.', `${label}: one honest shortfall line (never "this market only has")`);
    check((await page.getByTestId('goal-line').innerText()).includes("Goal 7,000 = what the client's inboxes can send in one run"), `${label}: the goal says where it comes from`);
    check(!/only has/.test(body), `${label}: no "only has" on an old card`);
    check(await page.getByTestId('copy-email').count() === 3 && await page.getByTestId('copy-variant').count() === 2, `${label}: an old card's per-variant blocks are grouped: Email 1 (Variant A + B inside), Email 2, Email 3`);
    check(!/LeadMagic|max_coverage|0\.002|leads\/company|TAM used up/.test(body), `${label}: no yield math or provider tips on the card`);
    check(!/\bIssue\b/.test(body) && !/^x$/m.test(body), `${label}: no "x" Issue`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval2-old-${label}.png`, fullPage: true });
    await page.getByRole('button', { name: /Details for the team/ }).click();
    check(/Copy question/.test(await page.getByTestId('team-details').innerText()), `${label}: the copy questions in the team details`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval2-old-details-${label}.png`, fullPage: true });
    check(await wide(page) <= 0, `${label}: no sideways scroll`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open(device, [copyNew]);
    const lines = await page.getByTestId('funnel-line').allInnerTexts();
    check(lines.length === 4, `${label}: approval 2 funnel has 4 lines (${lines.length})`);
    check(/Companies:\s*2,533 found → 2,493 usable \(98%\)\s*Good/.test(lines[0] ?? '') && /Contacts:.*\(79%\)\s*OK/s.test(lines[1] ?? '') && /Emails verified:.*\(37%\).*Low/s.test(lines[2] ?? '') && /Final leads:.*0\.22 per company.*Sheet.*Low/s.test(lines[3] ?? ''), `${label}: each funnel line has its % and score`);
    check(await page.getByTestId('leads-funnel').getByRole('link', { name: 'Sheet' }).count() === 1, `${label}: the sheet is a link on the final leads line`);
    check((await page.getByTestId('goal-line').innerText()).startsWith('Goal 2,000 = what this market has'), `${label}: the goal line says where it comes from (no fixed default)`);
    check((await page.getByTestId('shortfall').innerText()).includes('Short of goal by 1,455. 2,533 of ~31,854 matching companies pulled'), `${label}: the shortfall says how far, not "only has"`);
    check(await page.getByTestId('copy-email').count() === 3 && await page.getByTestId('copy-variant').count() === 2, `${label}: one block per email, Email 1 holds Variant A and B`);
    check((await page.getByTestId('atlas-take').innerText()).includes('I expect ~1 interested per 400 emails'), `${label}: Atlas's take (why + expected success) above the leads`);
    check(!/\d emails;|final leads,|copy questions? in the details/.test(await page.getByTestId('atlas-take').innerText()), `${label}: the take never repeats the counts below it`);
    check((await page.getByTestId('market-line').innerText()).trim() === 'Market: ~31,854 matching companies (Check TAM)', `${label}: the market line above Companies`);
    check((await page.getByTestId('signals-line').innerText()).startsWith('Signals checked: Meta pixel: found on 92%'), `${label}: the signals Scout checked`);
    const order = await page.getByTestId('copy-and-list').evaluate((el) => ['atlas-take', 'market-line', 'leads-funnel', 'signals-line', 'copy-variant'].map((id) => el.innerHTML.indexOf(`data-testid="${id}"`)));
    check(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), `${label}: take → market → funnel → signals → copy, in that order (${order.join(',')})`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval2-new-${label}.png`, fullPage: true });
    check(await wide(page) <= 0 && !errors.length, `${label}: new approval 2 fits, no errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    // BEFORE: the round-3 plan card (What we learned / Move / Who / Market / Offer / Proof / List goal / Angles).
    const { context, page, errors } = await open(device, [plan1]);
    const t = await page.getByTestId('plan-card').innerText();
    check(/What we learned/.test(t) && /1 interested per 393 emails vs agency 1 per 601/.test(t) && /Move\s*Top up: vocational schools still reply best/.test(t) && /Market\s*~3,100 matching companies/.test(t) && /List goal\s*3,000\+ = vocational schools are a 2,000-4,000 market/.test(t) && /Angle B\s*Empty seats \(tests pain point\)/.test(t) && !/inboxes can send/.test(t), `${label}: approval 1 says what we learned, the move and why, the market, the goal and its source`);
    check(await page.getByRole('button', { name: /^Show \d+ more$/ }).count() === 0, `${label}: approval 1 never collapses into "Show N more"`);
    check(!/Your brief|Move: top off|How the list is sized/.test(t), `${label}: brief echo and SOP reasoning are not on the card face`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval1-before-${label}.png`, fullPage: true });
    await page.getByRole('button', { name: /Show full plan/ }).click();
    check(/Your brief: Top off the best performer/.test(await page.getByTestId('team-details').innerText()), `${label}: the brief echo is in the full plan`);
    check(await wide(page) <= 0 && !errors.length, `${label}: approval 1 fits, no errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    // AFTER: the campaign thesis. Atlas's take on top, the sections in order, no filter-dump labels, the list at the bottom.
    const { context, page, errors } = await open(device, [planThesis]);
    const take = await page.getByTestId('atlas-take').innerText();
    check(/want capacity before tax season/.test(take), `${label}: thesis card: Atlas's take on top`);
    const t = await page.getByTestId('plan-card').innerText();
    const order = ['What we learned', 'Learned from', 'Campaign thesis', "Who we're going after", 'Market opportunity', 'Offer', 'What success looks like', "What we'll test", 'List'].map((x) => t.indexOf(x));
    check(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), `${label}: thesis sections in order (${order.join(',')})`);
    check(/Market\s*~14,200 companies/.test(t) && /managing partners of 10-25 person firms/.test(t) && /pain: tax-season overload vs turning away new clients/.test(t), `${label}: plain-words buyer, market size under the offer, real tests`);
    check(!/\bMove\b|List goal|Angle A|\bProof\s|\$1-10M|10-50 employees/.test(t), `${label}: no Move / Proof / Angle labels, no filter dump on the face`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval1-after-${label}.png`, fullPage: true });
    await page.getByRole('button', { name: /Show full plan/ }).click();
    check(/ICP \(the filters\): US accounting and bookkeeping firms, 10-50 employees/.test(await page.getByTestId('team-details').innerText()), `${label}: the filters are in the full plan`);
    check(await wide(page) <= 0 && !errors.length, `${label}: thesis card fits, no errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open(device, [planOld]);
    const t = await page.getByTestId('plan-card').innerText();
    check(/Proof\s*40 enrollments/.test(t) && /Angle A\s*Free funnel audit \(tests offer\)/.test(t) && /First 100 companies/.test(t), `${label}: old approval 1 keeps the plan facts and the first 100`);
    check(!/Your brief|Results so far|Campaign 7:|reason 15/.test(t), `${label}: old approval 1: brief echo, past results and the 15 reasons are off the card face`);
    await page.getByRole('button', { name: /Show full plan/ }).click();
    check(/reason 15/.test(await page.getByTestId('team-details').innerText()), `${label}: …and in the full plan`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval1-old-${label}.png`, fullPage: true });
    check(await wide(page) <= 0 && !errors.length, `${label}: old approval 1 fits, no errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open(device, [bounce]);
    check(await page.getByRole('button', { name: 'Show 3 more' }).count() === 1, `${label}: a long list collapses ("Show 3 more")`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/bounce-${label}.png`, fullPage: true });
    check(!errors.length, `${label}: no errors`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
