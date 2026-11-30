// Browser check for readable Decision cards (Alex 2026-11-30): approval 2 shows the leads, one shortfall line and
// the emails as blocks (an old card already in Airtable too: Issue "x", tips and ladder lines in Checked); approval 1
// shows one fact per line; long lists collapse. Desktop and iPhone 13, deviceScaleFactor 1.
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
const plan1 = card({ id: 'recD0000000000002', title: 'Approve campaign plan: [Acme] US Roofers, 11-50 Empl - DiscoLike (Missed Calls)', agent: 'Atlas', action: 'Approve Campaign Plan',
  issue: ['Client: Acme', 'Market: US roofing companies, 11-50 staff', 'Who: Owners, founders, GMs', 'Offer: Free missed-call audit', 'Proof: 781 interested leads in 5 months (client file: Twenty West case study)', 'List goal: 2,000+ leads (new industry test) · first pull 4,800 companies', 'Angle A (tests pain point): Missed calls', 'Angle B (tests solution angle): Speed to lead'].join('\n'),
  checked: `Move: new vertical\nWhy: Roofers have not been tried.\n\nFirst 100 companies: 81 fit, 19 not (81%) · Sheet: ${SHEET}\n\nQuestions for you:\n- Which roofing result can we quote: none in the client file or the Airtable offer.`,
  fix: '✅ = build the list (2,000+ leads, first pull 4,800 companies) and write the copy. ❌ = stop here; nothing more is spent.', details: 'The full plan:\nMove: new vertical\n\nHow the list is sized: …' });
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
    check((await page.getByTestId('shortfall').innerText()).includes('Short of the 7,000 goal: this market only has 545.'), `${label}: one shortfall line`);
    check(await page.getByTestId('copy-email').count() === 4, `${label}: 4 email blocks`);
    check(!/LeadMagic|max_coverage|0\.002|leads\/company|TAM used up/.test(body), `${label}: no yield math or provider tips on the card`);
    check(!/\bIssue\b/.test(body) && !/^x$/m.test(body), `${label}: no "x" Issue`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval2-old-${label}.png`, fullPage: true });
    await page.getByRole('button', { name: /Details for the team/ }).click();
    check(/Question from Scribe/.test(await page.getByTestId('team-details').innerText()), `${label}: Scribe's questions in the team details`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval2-old-details-${label}.png`, fullPage: true });
    check(await wide(page) <= 0, `${label}: no sideways scroll`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  {
    const { context, page, errors } = await open(device, [plan1]);
    const t = await page.locator('body').innerText();
    check(/Proof:\s*781 interested leads/.test(t) && /Angle A \(tests pain point\):\s*Missed calls/.test(t), `${label}: approval 1 facts, one per line`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/approval1-${label}.png`, fullPage: true });
    check(await wide(page) <= 0 && !errors.length, `${label}: approval 1 fits, no errors`);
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
