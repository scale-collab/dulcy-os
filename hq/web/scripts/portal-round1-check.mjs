// Browser check for Alex's portal walkthrough round 1 (2026-11-30), desktop and iPhone 13, with a mocked API:
// header "<Client> × Dulcy" (just "Dulcy" for Dulcy), HQ's greeting, "Next meeting with Dulcy", the "Needs your
// review" card and the review page's Approve / Request changes, campaign groups (Paused / Completed collapsed),
// the contact line, the top progress bar + skeletons while loading, the period picker, and an old Softr review link.
// The real portal bundle (built: `npm run build`, served by `vite preview`); nothing reaches a server.
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   node hq/web/scripts/portal-round1-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;

const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5183';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** The server's opaque key (sha256("portal:" + id), base64url, 12 characters). */
const opaque = (id) => createHash('sha256').update(`portal:${id}`).digest('base64url').slice(0, 12);

const REVIEW_REC = 'recCampReview00001'.slice(0, 17);
const REVIEW = opaque(REVIEW_REC);
const session = (client = 'Twenty West Media') => ({
  user: { email: 'pat@twentywest.com', name: 'Pat Doe', role: 'client' }, client: { name: client },
  channels: { email: true, linkedin: false, aiCaller: false, directMail: false },
  go: { meeting: 'https://calendly.com/x/y', esp: 'https://send.dulcy.io/', partnership: 'https://x.test/', contact: 'scale@dulcy.io' },
  badges: { unread: 0, tasks: 0, review: 1, feedback: 0, needs: 1 },
});
const row = (key, name, state, label, group, sent = 0) => ({ key, name, state, label, group, contacted: 0, sent, replies: 0, interested: 0, booked: 0, deliverability: state === 'live' ? 'healthy' : null, launch: '', started: '', finished: '' });
const CAMPAIGNS = [row(REVIEW, 'TW Dentists Q1', 'review', 'Waiting for your approval', 'approval'), row('LiveKey0000A', 'TW Clinics', 'live', 'Live', 'live', 1200), row('PrepKey0000A', 'TW Gyms', 'building', 'Being prepared', 'preparing'), row('DoneKey0000A', 'TW Old Campaign', 'finished', 'Completed', 'done', 3000)];
const GROUPS = [['approval', 'Waiting for your approval'], ['live', 'Live'], ['preparing', 'Being prepared'], ['done', 'Paused / Completed']].map(([key, label]) => ({ key, label, collapsed: key === 'done', campaigns: CAMPAIGNS.filter((c) => c.group === key) }));
const home = (next) => ({
  hello: 'Pat Doe', client: 'Twenty West Media', verdict: 'Yes. 2 meetings booked for you this month.',
  month: { interested: 4, booked: 2, live: 1, sent30: 900 }, next, lastBooked: null, tasks: { open: 0, top: [] }, todo: { review: 1, feedback: 0, unread: 0 },
  health: { status: 'healthy', text: 'Healthy.' }, readAt: new Date().toISOString(),
  needs: { tasks: [], review: [{ key: REVIEW, name: 'TW Dentists Q1' }], feedback: [], onboarding: false, count: 1 },
  results: { email: { label: 'Last 30 days', now: { sent: 900, replies: 30, interested: 7, booked: 2 }, before: { sent: 800, replies: 20, interested: 7, booked: 1 }, health: { status: 'healthy', text: 'Healthy.' } }, linkedin: null, aiCaller: null, directMail: false },
  campaigns: CAMPAIGNS.filter((c) => c.group !== 'done'), finishedCampaigns: 1,
});
const DETAIL = { ...CAMPAIGNS[0], approach: 'Email', thesis: 'Dentists want more patients.', targeting: [], emails: [{ step: 1, subject: 'quick idea', body: 'Hi {FIRST_NAME}' }], answer: { feedback: '', changes: '', comments: '', context: '' }, canReview: true, choices: { feedback: ['Approve Campaign', 'Request Changes'], changes: ['Copy', 'Lead List', 'Entire Campaign'], targeting: ['✅ Looks good — keep as is'] } };
const PERIOD = { channel: 'email', preset: 'last7', cur: { from: '2026-11-24', to: '2026-12-01', label: 'Last 7 days' }, prev: { from: '2026-11-17', to: '2026-11-24', label: 'The 7 days before' }, available: true, now: { sent: 210, replies: 9, interested: 3, booked: null }, before: { sent: 180, replies: 8, interested: 1, booked: 0 }, notes: ['Meetings booked: UNKNOWN before 2024-12-01 (the portal keeps two years of meetings).'] };

async function open({ device, client, sessionMs = 0, homeMs = 0, next = { title: 'Monthly review', day: '2026-12-03', at: '2026-12-03T19:00:00.000Z' }, path = '/hq/portal.html#/home' }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const asked = [];
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    asked.push(`${p}${u.search}`);
    const ok = (body, ms = 0) => wait(ms).then(() => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })).catch(() => undefined);
    if (p === '/portal/session') return ok(session(client), sessionMs);
    if (p === '/portal/home') return ok(home(next), homeMs);
    if (p === '/portal/campaigns') return ok({ campaigns: CAMPAIGNS, groups: GROUPS, readAt: new Date().toISOString() }, 300);
    if (p === `/portal/campaign/${REVIEW}`) return ok(DETAIL, 200);
    if (p === '/portal/period') return ok(PERIOD, 600);
    if (p === '/portal/onboarding') return ok({ ready: true, fields: [{ key: 'company', label: 'Company name', kind: 'text', group: 'Your company', choices: [], value: 'Twenty West Media' }] }, 1500);
    if (p === '/auth/config') return ok({ google: false, portal: true });
    return ok({});
  });
  // An old Softr page (portal.dulcy.io/campaign-calendar?...): the portal server answers portal.html for it.
  if (!path.startsWith('/hq/')) {
    const html = await (await fetch(`${BASE}/hq/portal.html`)).text();
    await context.route(`${BASE}${path.split('?')[0]}*`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
  }
  await page.goto(`${BASE}${path}`);
  return { context, page, errors, asked };
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

for (const device of [null, 'iPhone 13']) {
  const L = device ? 'phone' : 'desktop';
  // 1. Opening: never blank. The top bar and page-shaped placeholders while the session and Home load.
  {
    const { context, page, errors } = await open({ device, sessionMs: 1500, homeMs: 1500 });
    await wait(400);
    check(await page.locator('.top-progress').isVisible(), `${L}: the slim top progress bar shows while the portal opens`);
    check(await page.getByRole('status', { name: 'Loading' }).first().isVisible(), `${L}: page-shaped placeholders while the portal opens (no blank screen)`);
    await page.getByText(/Good (morning|afternoon|evening), Pat\./).waitFor({ timeout: 6000 });
    check(true, `${L}: HQ's greeting "Good …, Pat."`);
    await page.getByText('Yes. 2 meetings booked').waitFor({ timeout: 6000 });
    await wait(300);
    check(!(await page.locator('.top-progress').isVisible()), `${L}: the progress bar goes when everything has loaded`);
    check(await page.getByText('Twenty West Media × Dulcy').first().isVisible(), `${L}: header "Twenty West Media × Dulcy"`);
    check(!(await page.getByText(/^with Dulcy$/).count()), `${L}: no "with Dulcy" line`);
    check(!(await page.getByText(/^Hi Pat/).count()), `${L}: no "Hi Pat" kicker`);
    // Needs your review: first on the page, above the numbers.
    const card = page.getByRole('heading', { name: 'Needs your review' });
    check(await card.isVisible(), `${L}: "Needs your review" card`);
    const yCard = (await card.boundingBox()).y, yNums = (await page.getByText('Is it working?').boundingBox()).y;
    check(yCard < yNums, `${L}: the review card is above the numbers`);
    check(await page.getByText('Next meeting with Dulcy').isVisible(), `${L}: "Next meeting with Dulcy"`);
    check(await page.getByText(/Thu, Dec 3 · \d{1,2}:\d{2}/).isVisible(), `${L}: the next meeting's date and time`);
    check(!(await page.getByText('Your next call with us').count()), `${L}: the old "Your next call with us" title is gone`);
    check(await page.getByText('Questions? Message us in your Slack channel with us, or email').isVisible() && await page.locator('a[href="mailto:scale@dulcy.io"]').isVisible(), `${L}: the new contact line with scale@dulcy.io`);
    check(!(await page.getByText('Reply to any email from your Dulcy team').count()), `${L}: the old contact line is gone`);
    check(await noSideScroll(page), `${L}: no sideways scroll on Home`);
    // The period picker: default is Last 30 days vs the 30 days before; another choice asks /portal/period.
    const sel = page.getByLabel('Compare').first();
    check((await sel.inputValue()) === 'last30', `${L}: the period picker starts at "Last 30 days vs the 30 days before"`);
    check(await page.getByText('compared with the 30 days before').isVisible(), `${L}: the default numbers are unchanged`);
    await sel.selectOption('last7');
    await page.getByText('Last 7 days', { exact: true }).first().waitFor({ timeout: 3000 });
    await page.getByText('210').waitFor({ timeout: 3000 });
    check(await page.getByText('compared with The 7 days before').isVisible(), `${L}: "Last 7 days · compared with The 7 days before"`);
    check(await page.getByText('Up from 180').isVisible(), `${L}: the change against the period before`);
    check(await page.getByText('UNKNOWN', { exact: true }).isVisible(), `${L}: an unknown number says UNKNOWN (never 0)`);
    await sel.selectOption('custom');
    check(await page.getByText('Pick the dates to compare.').isVisible(), `${L}: custom dates wait for both dates`);
    await page.getByLabel('From: start').fill('2026-11-01');
    await page.getByLabel('From: end').fill('2026-11-10');
    await page.getByText('210').waitFor({ timeout: 3000 });
    check(true, `${L}: a custom range shows its numbers`);
    // One tap: the review page, with Approve / Request changes.
    await page.getByRole('button', { name: /TW Dentists Q1\s*Review/ }).click();
    await page.getByText('This campaign is waiting for your approval.').waitFor({ timeout: 4000 });
    check(await page.getByRole('button', { name: 'Approve', exact: true }).isVisible() && await page.getByRole('button', { name: 'Request changes' }).isVisible(), `${L}: the review page has Approve and Request changes on top`);
    await page.getByRole('button', { name: 'Request changes' }).click();
    await wait(600);
    check((await page.getByRole('radio', { name: 'Request Changes' }).getAttribute('aria-checked')) === 'true', `${L}: "Request changes" picks it in the review form`);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await wait(600);
    check(await page.getByRole('button', { name: 'Approve campaign' }).isVisible(), `${L}: "Approve" picks it and the form's button says "Approve campaign"`);
    check(await noSideScroll(page), `${L}: no sideways scroll on the review page`);
    check(!errors.length, `${L}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2. Campaigns grouped: Waiting for your approval · Live · Being prepared · Paused / Completed (collapsed).
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/campaigns' });
    await page.getByRole('region', { name: 'Waiting for your approval' }).waitFor({ timeout: 5000 });
    const order = await page.locator('section[aria-label]').evaluateAll((s) => s.map((x) => x.getAttribute('aria-label')).filter((x) => ['Waiting for your approval', 'Live', 'Being prepared', 'Paused / Completed'].includes(x)));
    check(JSON.stringify(order) === JSON.stringify(['Waiting for your approval', 'Live', 'Being prepared', 'Paused / Completed']), `${L}: campaign groups in order (${order.join(' · ')})`);
    check(!(await page.getByText('TW Old Campaign').count()), `${L}: Paused / Completed starts collapsed`);
    await page.getByRole('button', { name: /Paused \/ Completed/ }).click();
    await page.locator('text=TW Old Campaign >> visible=true').first().waitFor({ timeout: 2000 });
    check(true, `${L}: one tap opens Paused / Completed`);
    check(await noSideScroll(page), `${L}: no sideways scroll on Campaigns`);
    check(!errors.length, `${L}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 3. An Account sheet that loads slowly (Onboarding answers): placeholders and the top bar, then the answers.
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/account/onboarding' });
    await page.getByRole('dialog').waitFor({ timeout: 5000 });
    await wait(300);
    check(await page.getByRole('dialog').getByRole('status', { name: 'Loading' }).isVisible() && await page.locator('.top-progress').isVisible(), `${L}: Onboarding shows placeholders and the top bar while it loads`);
    await page.getByRole('dialog').getByText('Company name').waitFor({ timeout: 4000 });
    check(true, `${L}: then the answers`);
    await context.close();
  }
}

// 4. Dulcy's own portal: just "Dulcy"; no meeting booked: a "Book a call" button.
{
  const { context, page } = await open({ client: 'Dulcy', next: null });
  await page.getByText('Next meeting with Dulcy').waitFor({ timeout: 5000 });
  const head = (await page.locator('header').first().innerText()).trim();
  check(/^Dulcy\b/.test(head) && !head.includes('×') && !/Dulcy\s+with\s+Dulcy/.test(head), `Dulcy's portal header is just "Dulcy" (${head.split('\n')[0]})`);
  // 2026-11-30: no "Not booked yet" wording (booking is not a task): just Book.
  check(!(await page.getByText('Not booked yet').count()) && await page.getByRole('link', { name: 'Book a call with Alexander', exact: true }).isVisible(), 'no meeting: just "Book" (a call with Alexander)');
  check((await page.title()) === 'Dulcy', `the tab title is "Dulcy" (${await page.title()})`);
  await context.close();
}

// 5. The old Softr "Review & Approve Campaign" link lands on that campaign's review.
{
  const softr = `/campaign-calendar?modal=${encodeURIComponent(`/campaign-overview?recordId=${REVIEW_REC}`)}&modalSize=L`;
  const { context, page, asked } = await open({ path: softr });
  await page.getByText('This campaign is waiting for your approval.').waitFor({ timeout: 6000 }).catch(() => undefined);
  check(asked.includes(`/portal/campaign/${REVIEW}`) && await page.getByText('This campaign is waiting for your approval.').isVisible(), 'old Softr review link: opens that campaign\'s review page');
  check(page.url().endsWith(`#/campaign/${REVIEW}/review`), `old Softr review link: the route is #/campaign/<key>/review (${page.url().split('#')[1]})`);
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
