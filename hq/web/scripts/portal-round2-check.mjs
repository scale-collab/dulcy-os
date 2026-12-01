// Browser check for Alex's portal walkthrough round 2 (2026-11-30), desktop (1280) and iPhone 13 (390), mocked API:
// the compact results row (channel pills + period pill), Getting started on Home, "Next meeting with Dulcy" with both
// kinds of call (right column on a computer, 2nd on the phone), one-line "Needs you", "Your inboxes", the Leads pipeline
// (totals strip, columns / stage tabs, Show more, the centered loader), View receipt, the onboarding multi-choices, the
// owner's "View as client" (read only), and a sign-up with an email that already has an account.
// Screenshots (deviceScaleFactor 1) go to SHOTS (default /tmp/portal-round2).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   node hq/web/scripts/portal-round2-check.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5183';
const SHOTS = process.env.SHOTS ?? '/tmp/portal-round2';
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

const TALK = 'https://calendly.com/dulcymedia/talk-with-dulcy';
const TRAIN = 'https://calendly.com/dulcymedia/sales-training-with-alexander';
const session = (o = {}) => ({
  user: { email: 'pat@twentywest.com', name: 'Pat Doe', role: 'client' }, client: { name: o.client ?? 'Twenty West Media' },
  channels: { email: true, linkedin: !!o.li, aiCaller: false, directMail: false },
  go: { meeting: TALK, training: TRAIN, esp: 'https://send.dulcy.io/', partnership: 'https://x.test/', contact: 'scale@dulcy.io' },
  badges: { unread: 0, tasks: 1, review: 0, feedback: 1, needs: 3 }, ...(o.viewer ? { viewer: o.viewer } : {}),
});
const home = (o = {}) => ({
  hello: 'Pat Doe', client: 'Twenty West Media', verdict: 'Yes. 2 meetings booked for you this month.',
  month: { interested: 4, booked: 2, live: 1, sent30: 900 }, next: null, lastBooked: null, tasks: { open: 1, top: [] }, todo: { review: 0, feedback: 1, unread: 0 },
  health: { status: 'healthy', text: 'Healthy.' }, readAt: new Date().toISOString(),
  meetings: { call: { title: 'Pat Doe: Talk with Alexander', day: iso(3) }, training: null, other: o.other ? { title: 'Dulcy Meeting', day: iso(1) } : null },
  pathway: { steps: [{ step: 'Your portal is set up', done: true }, { step: 'Onboarding form filled in', done: true }, { step: 'First campaign ready for your review', done: false }, { step: 'First campaign live', done: false }, { step: 'First meeting booked', done: false }], done: 2, next: 'First campaign ready for your review', onHome: o.newClient !== false },
  needs: {
    tasks: [{ key: 'TaskKey0000A', name: 'Record a 30-second intro video for your LinkedIn', details: 'Use your phone. **Landscape**, good light.', stage: 'open', updated: '', files: [] }],
    review: [], feedback: [{ key: 'LeadKey0000A', name: 'Jane Doe', company: 'Acme Dental', bookedOn: '2026-11-19' }], onboarding: false, count: 2,
  },
  results: {
    email: { label: 'Last 30 days', now: { sent: 900, replies: 30, interested: 7, booked: 2 }, before: { sent: 800, replies: 20, interested: 7, booked: 1 }, health: { status: 'healthy', text: 'Healthy.' } },
    linkedin: o.li ? { label: 'Last 30 days', now: { sent: 50, accepted: 20, replies: 5, booked: 1 }, before: null } : null, aiCaller: null, directMail: false,
  },
  campaigns: [{ key: 'CampKey0000A', name: 'TW Dentists', state: 'review', label: 'Waiting for your approval', group: 'approval', sent: 0, replies: 0, interested: 0, booked: 0 }], finishedCampaigns: 0,
});
const lead = (i, stage, extra = {}) => ({ key: `L${String(i).padStart(11, '0')}`, name: `Lead ${i}`, company: i === 2 ? 'Acme Dental Group of Northern California' : 'Co', campaign: i === 2 ? 'Acme Dental Group of Northern California' : 'Co', stage, date: '2026-11-20T15:00:00Z', bookedOn: '', message: 'Sure, send times', feedback: false, feedbackDue: false, lastFeedback: null, deal: false, ...extra });
const COLS = [['new', 'New interested', 'New Interested', 34], ['talking', 'In conversation', 'In Conversation', 0], ['booked', 'Meeting booked', 'Booked Meeting', 2], ['held', 'Call done', 'Completed Meeting', 1], ['won', 'Closed won', 'Closed Deal', 1], ['lost', 'Closed lost', 'Lost', 1]];
const pipeline = (o = {}) => ({
  columns: COLS.map(([key, label, stage, count]) => ({ key, label, count, more: count > 30, leads: Array.from({ length: Math.min(30, count) }, (_, i) => lead(i + (key === 'new' ? 0 : 100 + COLS.findIndex((c) => c[0] === key) * 10), stage, key === 'booked' ? { bookedOn: '2026-11-25', feedbackDue: i === 0 } : key === 'won' ? { deal: true, bookedOn: '2026-10-02' } : {})) })),
  total: 39, shown: 39, needFeedback: 1, deals: { count: 1, value: 12000 }, readAt: new Date().toISOString(),
  totals: { interested: 39, meetings: 4, deals: 1, dealValue: 12000, perMeeting: o.unknown ? null : { value: 1500, currency: 'USD', paid: 6000, meetings: 4 }, toMeetingPct: o.unknown ? null : 15, range: 'All time' },
});
const BILLS = [{ key: 'InvKey0000A1', number: 'INV-1', amount: 3000, currency: 'USD', day: '2026-11-01', state: 'Paid', from: '', to: '', view: 'invoice' }, { key: 'InvKey0000A2', number: 'INV-2', amount: 3000, currency: 'USD', day: '2026-10-01', state: 'Paid', from: '', to: '', view: '' }];
const ONB = { ready: true, fields: [
  { key: 'company', label: 'Company name', kind: 'text', group: 'Your company', choices: [], value: 'Twenty West Media' },
  { key: 'size', label: 'Company size of your ideal clients', kind: 'multi', group: 'Ideal clients', choices: ['1-10', '11-20', '21-50'], value: '11-20, 21-50' },
  { key: 'prospectList', label: 'Your list of prospects or old leads to start with', kind: 'files', group: 'Ideal clients', choices: [], value: '', files: [{ name: 'leads.csv', href: 'https://dl.airtable.com/x/leads.csv' }] },
] };
const DETAIL = { key: 'CampKey0000A', name: 'TW Dentists', state: 'review', label: 'Waiting for your approval', group: 'approval', contacted: 0, sent: 0, replies: 0, interested: 0, booked: 0, deliverability: null, launch: '', started: '', finished: '', approach: 'Email', thesis: 'Dentists want more patients.', targeting: [], emails: [{ step: 1, subject: 'quick idea', body: 'Hi' }], answer: { feedback: '', changes: '', comments: '', context: '' }, canReview: true, choices: { feedback: ['Approve Campaign', 'Request Changes'], changes: ['Copy'], targeting: [] } };

async function open({ device, path = '/hq/portal.html#/home', o = {}, pipeMs = 0, signedOut = false }) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const asked = [];
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    asked.push({ p: `${p}${u.search}`, headers: route.request().headers() });
    const ok = (body, ms = 0, status = 200) => wait(ms).then(() => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })).catch(() => undefined);
    if (p === '/portal/session') return signedOut ? ok({ error: 'sign in first' }, 0, 401) : ok(session(o));
    if (p === '/portal/home') return ok(home(o));
    if (p === '/portal/pipeline') {
      if (u.searchParams.get('col')) return ok({ key: 'new', label: 'New interested', count: 34, more: false, leads: [30, 31, 32, 33].map((i) => lead(i, 'New Interested')) }, 200);
      if (u.searchParams.get('view') === 'meetings') return ok({ meetings: [lead(101, 'Booked Meeting', { bookedOn: '2026-11-25' })], count: 1 });
      return ok(pipeline(o), pipeMs);
    }
    if (p === '/portal/billing') return ok({ items: BILLS, readAt: new Date().toISOString() });
    if (p === '/portal/onboarding') return ok(ONB);
    if (p === '/portal/campaign/CampKey0000A') return ok(DETAIL);
    // 2026-12-01: per login, where each type goes (Text · Email · Slack; the portal always).
    if (p === '/portal/notify-prefs') return ok({ types: ['Interested lead', 'Meeting booked', 'Campaign needs your review / created', 'Campaign status updates', 'Daily summary', 'New task for you', 'New document', 'Weekly report'].map((label, i) => ({ key: `k${i}`, label, sub: '', channels: { sms: false, email: false, slack: true } })), channels: [{ key: 'sms', label: 'Text', available: false, note: 'Coming soon' }, { key: 'email', label: 'Email', available: true, note: '' }, { key: 'slack', label: 'Slack', available: true, note: 'Your shared channel with us' }], email: 'pat@x.test', saved: false, updatedAt: null, canChange: true });
    if (p === '/portal/notifications') return ok({ items: [], readAt: new Date().toISOString() });
    if (p === '/auth/config') return ok({ google: false, portal: true });
    if (p === '/auth/signup') return ok({ error: 'You already have an account. Sign in (or reset your password).', clash: 'exists', email: 'alex@dulcy.io' }, 0, 409);
    return ok({});
  });
  await page.goto(`${BASE}${path}`);
  return { context, page, errors, asked };
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const box = async (loc) => (await loc.first().boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };

for (const device of [null, 'iPhone 13']) {
  const L = device ? 'phone' : 'desktop';
  // 1. Home: Getting started, the results row, meetings, needs you, your inboxes.
  {
    const { context, page, errors } = await open({ device, o: { li: true, other: true } });
    await page.getByText('Yes. 2 meetings booked').waitFor({ timeout: 6000 });
    await wait(300);
    await page.screenshot({ path: `${SHOTS}/${L}-home.png`, fullPage: true });
    const gs = await box(page.getByRole('heading', { name: 'Getting started' }));
    const res = await box(page.getByText('Is it working?'));
    check(gs.height > 0 && gs.y < res.y, `${L}: Getting started is at the top, under the greeting`);
    check(await page.getByText('Next: First campaign ready for your review').isVisible() && await page.getByRole('progressbar', { name: 'Progress' }).first().isVisible(), `${L}: Getting started has a progress line and the next step`);
    // The results row: channel pills sized to their text + the period pill, on one row.
    const email = await box(page.getByRole('radio', { name: 'Email' }));
    const per = await box(page.locator('label:has(select[aria-label="Compare"])'));
    check(email.width > 0 && email.width < 110, `${L}: the channel pill is sized to its text (${Math.round(email.width)} px)`);
    check(Math.abs(email.y - per.y) < 12 && per.width < 200, `${L}: the period is a small pill on the same row (${Math.round(per.width)} px)`);
    // Meetings with Dulcy: both kinds, each with its own Book.
    const book = page.getByRole('link', { name: 'Book sales training' });
    check(await book.isVisible() && (await book.getAttribute('href')) === TRAIN, `${L}: Sales training not booked → Book (sales-training-with-alexander)`);
    check(await page.getByText('Strategy call', { exact: true }).isVisible() && !(await page.getByRole('link', { name: 'Book a strategy call', exact: true }).count()) && await page.getByRole('link', { name: 'Book a strategy call (another)' }).isVisible(), `${L}: the strategy call is booked (Next: its date, Book another)`);
    check(await page.getByText('Next meeting', { exact: true }).isVisible(), `${L}: a booked call of UNKNOWN kind shows as "Next meeting"`);
    check(!(await page.locator('a[href*="outreach-consultation"]').count()), `${L}: the prospect sales-call link is nowhere`);
    const meet = await box(page.getByText('Next meeting with Dulcy'));
    const needs = await box(page.getByText(/^Needs you/));
    const camps = await box(page.getByText(/^Your campaigns/));
    if (device) check(res.y < meet.y && meet.y < needs.y && needs.y < camps.y, `${L}: order is results, meetings, needs you, campaigns`);
    else check(meet.x > res.x + 300 && meet.y < needs.y && Math.abs(meet.y - res.y) < 40, `${L}: meetings head the right column, above Needs you`);
    // Viewport shots (the phone's bottom bar covers part of a full-page shot): the results card, then Needs you.
    await page.getByText('Is it working?').evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
    await page.screenshot({ path: `${SHOTS}/${L}-home-results.png` });
    await page.getByText(/^Needs you/).evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
    await page.screenshot({ path: `${SHOTS}/${L}-home-needs.png` });
    // Needs you: one short line per item.
    const fb = page.getByRole('button', { name: /Call feedback: Jane Doe, Acme Dental/ });
    check(await fb.isVisible() && (await box(fb)).height < (device ? 72 : 60), `${L}: "Call feedback: Jane Doe, Acme Dental · 11/19" on one line`);
    const task = page.getByRole('button', { name: /Task: Record a 30-second intro video/ });
    check(await task.isVisible() && await page.getByRole('button', { name: 'Mark done' }).isVisible(), `${L}: the task with Mark done`);
    check(!(await page.getByText('Landscape').count()), `${L}: task details are hidden until tapped`);
    await task.click();
    check(await page.getByText('Landscape').isVisible(), `${L}: tapping the task shows its details`);
    // Your inboxes: in the header and on Home.
    check((await page.locator('header a[href="https://send.dulcy.io/"]').count()) === 1 && await page.getByRole('link', { name: /Your inboxes.*send\.dulcy\.io/ }).first().isVisible(), `${L}: "Your inboxes" in the header and on Home`);
    check(await noSideScroll(page), `${L}: no sideways scroll on Home`);
    check(!errors.length, `${L}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 1b. One channel: no channel bar at all; a client past the start: no Getting started.
  {
    const { context, page } = await open({ device, o: { newClient: false } });
    await page.getByText('Yes. 2 meetings booked').waitFor({ timeout: 6000 });
    check(!(await page.getByRole('radiogroup', { name: 'Channel' }).count()), `${L}: one channel: no channel bar`);
    check(!(await page.getByRole('heading', { name: 'Getting started' }).count()), `${L}: Getting started leaves Home after the first campaign is live`);
    // A waiting campaign on Home opens its review page.
    await page.getByRole('button', { name: /TW Dentists/ }).click();
    await page.getByText('This campaign is waiting for your approval.').waitFor({ timeout: 4000 });
    check(page.url().endsWith('#/campaign/CampKey0000A/review') && await page.getByRole('button', { name: 'Approve', exact: true }).isVisible(), `${L}: tapping a waiting campaign opens its review (Approve / Request changes)`);
    await context.close();
  }
  // 2. Leads: the centered loader, then the totals strip and the pipeline.
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/leads', pipeMs: 1800 });
    await wait(900);
    const loader = page.getByRole('status', { name: 'Loading' }).filter({ hasText: 'Loading your leads…' });
    check(await loader.isVisible(), `${L}: "Loading your leads…" in the middle while it loads`);
    const lb = await box(loader);
    const vp = page.viewportSize();
    check(lb.y > 80 && lb.y + lb.height / 2 < vp.height, `${L}: the loader is in the page, not only the top bar`);
    await page.screenshot({ path: `${SHOTS}/${L}-leads-loading.png` });
    await page.getByRole('region', { name: 'Totals' }).waitFor({ timeout: 6000 });
    await wait(300);
    await page.screenshot({ path: `${SHOTS}/${L}-leads.png`, fullPage: true });
    const totals = page.getByRole('region', { name: 'Totals' });
    for (const t of ['Interested leads', 'Meetings booked', 'Deals closed', 'Revenue you reported', 'Investment per meeting', 'Interested → meeting']) check(await totals.getByText(t, { exact: true }).isVisible(), `${L}: totals strip: ${t}`);
    check(await totals.getByText('$1,500').isVisible() && await totals.getByText('15%', { exact: true }).isVisible(), `${L}: investment per meeting and interested → meeting`);
    if (!device) {
      const cols = await page.locator('section[aria-label]').evaluateAll((s) => s.map((x) => x.getAttribute('aria-label')).filter((x) => /: \d+$/.test(x)));
      check(JSON.stringify(cols) === JSON.stringify(['New interested: 34', 'In conversation: 0', 'Meeting booked: 2', 'Call done: 1', 'Closed won: 1', 'Closed lost: 1']), `${L}: the stages as columns (${cols.join(' · ')})`);
      const first = await box(page.getByRole('button', { name: 'Lead 0, Co' }));
      check(first.height > 0 && first.height < 110, `${L}: a compact card (${Math.round(first.height)} px)`);
      await page.getByRole('button', { name: /Show more \(4 more\)/ }).click();
      await page.getByRole('button', { name: 'Lead 33, Co' }).waitFor({ timeout: 3000 });
      check(true, `${L}: Show more loads the next cards of a column`);
    } else {
      const tabs = page.getByRole('tablist', { name: 'Stage' });
      check(await tabs.getByRole('tab', { name: /New interested\s*34/ }).isVisible(), `${L}: stage tabs with counts`);
      await tabs.getByRole('tab', { name: /Meeting booked\s*2/ }).click();
      check(await page.getByRole('tabpanel', { name: 'Meeting booked' }).getByRole('button').first().isVisible() && !(await page.getByRole('button', { name: 'Lead 0, Co' }).isVisible()), `${L}: a tab shows that stage's cards`);
    }
    await page.getByRole('switch', { name: /Feedback needed/ }).click();
    await wait(400);
    check(await page.getByRole('switch', { name: /Feedback needed/ }).getAttribute('aria-checked') === 'true', `${L}: the "Feedback needed" filter`);
    await page.getByRole('radio', { name: 'Meetings' }).click();
    await page.getByText('Give feedback').first().waitFor({ timeout: 3000 }).catch(() => undefined);
    check(await page.getByRole('button', { name: /Lead 101/ }).isVisible(), `${L}: the Meetings view`);
    check(await noSideScroll(page), `${L}: no sideways scroll on Leads`);
    check(!errors.length, `${L}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2b. A number that cannot be read says UNKNOWN.
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/leads', o: { unknown: true } });
    await page.getByRole('region', { name: 'Totals' }).waitFor({ timeout: 6000 });
    check((await page.getByRole('region', { name: 'Totals' }).getByText('UNKNOWN').count()) === 2, `${L}: investment per meeting and interested % say UNKNOWN when unknown`);
    await context.close();
  }
  // 3. Billing: every invoice has View receipt (greyed out when there is none).
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/account/billing' });
    await page.getByRole('dialog').getByText('INV-1').waitFor({ timeout: 5000 });
    check(await page.getByRole('button', { name: 'View receipt' }).isVisible() && await page.getByText('Receipt not available').isVisible(), `${L}: View receipt, or "Receipt not available"`);
    await page.screenshot({ path: `${SHOTS}/${L}-billing.png` });
    await context.close();
  }
  // 4. Onboarding: multiple choices as chips; the prospect list as a file link.
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/account/onboarding' });
    await page.getByRole('dialog').getByText('Company name').waitFor({ timeout: 5000 });
    check(await page.getByRole('link', { name: 'leads.csv' }).isVisible(), `${L}: the prospect list file is shown`);
    await page.getByRole('button', { name: 'Edit answers' }).click();
    check((await page.getByRole('checkbox', { name: '21-50' }).getAttribute('aria-checked')) === 'true' && (await page.getByRole('checkbox', { name: '1-10' }).getAttribute('aria-checked')) === 'false', `${L}: several choices pick as chips`);
    await context.close();
  }
  // 5. Notifications: every client-facing automation, each with Text / Email / Slack (2026-12-01).
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/account/notifications' });
    // 2026-11-30: the settings sit behind the gear (the bell shows only the notifications).
    await page.getByRole('button', { name: 'Notification settings' }).click();
    await page.getByRole('checkbox', { name: 'Weekly report by Email' }).waitFor({ timeout: 5000 });
    check((await page.getByRole('checkbox').count()) === 24 && await page.getByRole('checkbox', { name: 'New task for you by Slack' }).isVisible(), `${L}: 8 notification types × Text / Email / Slack (task, document, weekly report included)`);
    await context.close();
  }
}

// 6. The owner: Dulcy's own account with "View as client"; another client is read only.
{
  const viewer = { current: 'TwKey000000A', own: 'DulcyKey000A', readOnly: true, clients: [{ key: 'DulcyKey000A', name: 'Dulcy' }, { key: 'TwKey000000A', name: 'Twenty West Media' }] };
  const { context, page, asked } = await open({ o: { viewer, newClient: false }, path: '/hq/portal.html#/campaign/CampKey0000A/review' });
  await page.getByText('Read only: you are viewing their portal.', { exact: false }).waitFor({ timeout: 5000 });
  check(await page.getByText(/Viewing\s+Twenty West Media\s+as they see it\. Read only\./).isVisible(), 'owner: the read-only banner');
  check(!(await page.getByRole('button', { name: 'Approve', exact: true }).count()) && !(await page.getByRole('button', { name: 'Approve campaign' }).count()), 'owner viewing a client: no Approve / Request changes');
  check(await page.getByLabel('View as client').isVisible(), 'owner: the "View as client" picker');
  await page.screenshot({ path: `${SHOTS}/desktop-owner-view.png` });
  await page.evaluate(() => sessionStorage.setItem('portal.viewClient', 'TwKey000000A'));
  await page.reload();
  await page.getByText(/as they see it/).waitFor({ timeout: 5000 });
  check(asked.some((a) => a.p === '/portal/session' && a.headers['x-portal-client'] === 'TwKey000000A'), 'owner: the picked client goes with each portal call');
  await context.close();
}

// 7. Sign-up with an email that already has an account: say so, then Sign in with the email filled in.
for (const device of [null, 'iPhone 13']) {
  const L = device ? 'phone' : 'desktop';
  const { context, page } = await open({ device, signedOut: true, path: '/hq/portal.html#/signup' });
  await page.getByLabel('Your name').waitFor({ timeout: 5000 });
  await page.getByLabel('Your name').fill('Alex');
  await page.getByLabel('Work email').fill('alex@dulcy.io');
  await page.locator('input[autocomplete="new-password"]').first().fill('a long password 123');
  await page.getByLabel('Password again').fill('a long password 123');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText('You already have an account. Sign in (or reset your password).').waitFor({ timeout: 4000 });
  check(true, `${L}: sign-up with an existing email says "You already have an account"`);
  await page.screenshot({ path: `${SHOTS}/${L}-signup-exists.png` });
  await page.getByRole('alert').getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Sign in to your portal' }).waitFor({ timeout: 3000 });
  check((await page.getByLabel('Email').inputValue()) === 'alex@dulcy.io', `${L}: Sign in opens with the email filled in`);
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
