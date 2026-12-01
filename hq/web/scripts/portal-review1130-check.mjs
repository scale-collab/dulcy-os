// Browser check for Alex's live portal review (2026-11-30, night), desktop (1280) and iPhone 13 (390), mocked API:
// lead cards (name, campaign, last reply date and time only), the totals strip ("Interested → meeting", all time), drag
// and drop between stages on a computer (writes the lead's Pipeline Stage; the phone keeps tap → stage menu), the lead
// page (details on top, "Replied …", Report closed deal / Call feedback, the conversation as HQ's thread, newest at the
// bottom), Home "Emails per meeting", calls with Dulcy (Next + Book another / just Book), and the notifications (each with
// its X, Dismiss all, the settings behind the gear).
// Screenshots (deviceScaleFactor 1) go to SHOTS (default /tmp/portal-review1130).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   node hq/web/scripts/portal-review1130-check.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5183';
const SHOTS = process.env.SHOTS ?? '/tmp/portal-review1130';
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

const TALK = 'https://calendly.com/dulcymedia/talk-with-dulcy';
const TRAIN = 'https://calendly.com/dulcymedia/sales-training-with-alexander';
const CAMPAIGN = '[Human Marketing] DTC Consumer Brands, Shopify, $1M-$100M Rev, USA - Direct Emails';
const session = () => ({
  user: { email: 'pat@human.test', name: 'Pat Doe', role: 'client' }, client: { name: 'Human Marketing' },
  channels: { email: true, linkedin: false, aiCaller: false, directMail: false },
  go: { meeting: TALK, training: TRAIN, esp: 'https://send.dulcy.io/', partnership: 'https://x.test/', contact: 'scale@dulcy.io' },
  badges: { unread: 2, tasks: 0, review: 0, feedback: 0, needs: 0 },
});
const home = () => ({
  hello: 'Pat Doe', client: 'Human Marketing', verdict: 'Yes. 10 meetings booked for you this month.',
  month: { interested: 20, booked: 10, live: 1, sent30: 12400 }, next: null, lastBooked: null, tasks: { open: 0, top: [] }, todo: { review: 0, feedback: 0, unread: 2 },
  health: { status: 'healthy', text: 'Healthy.' }, readAt: new Date().toISOString(),
  meetings: { call: { title: 'Pat Doe: Talk with Alexander', day: iso(3), at: `${iso(3)}T18:00:00Z` }, training: null, other: null },
  pathway: { steps: [], done: 5, next: '', onHome: false },
  needs: { tasks: [], review: [], feedback: [], onboarding: false, count: 0 },
  results: { email: { label: 'Last 30 days', now: { sent: 12400, replies: 80, interested: 20, booked: 10 }, before: null, perMeeting: 1240, health: { status: 'healthy', text: 'Healthy.' } }, linkedin: null, aiCaller: null, directMail: false },
  campaigns: [], finishedCampaigns: 0,
});
const lead = (i, stage) => ({ key: `L${String(i).padStart(11, '0')}`, name: `Lead ${i}`, company: 'Hidden Company Inc', campaign: CAMPAIGN, stage, date: '2026-11-29T20:05:00Z', bookedOn: '', message: 'Sure', feedback: false, feedbackDue: false, lastFeedback: null, deal: false });
const COLS = [['new', 'New interested', 'New Interested', 3], ['talking', 'In conversation', 'In Conversation', 1], ['booked', 'Meeting booked', 'Booked Meeting', 1], ['held', 'Call done', 'Completed Meeting', 0], ['won', 'Closed won', 'Closed Deal', 0], ['lost', 'Closed lost', 'Lost', 0]];
// moved: lead key → its new stage (the mock server remembers a drag's write, as Airtable would).
const pipeline = (moved = {}) => {
  const all = COLS.flatMap(([, , stage, count], c) => Array.from({ length: count }, (_, i) => lead(c * 10 + i, stage))).map((l) => (moved[l.key] ? { ...l, stage: moved[l.key] } : l));
  return {
  columns: COLS.map(([key, label, stage]) => { const leads = all.filter((l) => l.stage === stage); return { key, label, count: leads.length, more: false, leads }; }),
  total: 5, shown: 5, needFeedback: 0, deals: { count: 0, value: 0 }, readAt: new Date().toISOString(),
  totals: { interested: 5, meetings: 1, deals: 0, dealValue: 0, perMeeting: { value: 1500, currency: 'USD', paid: 1500, meetings: 1 }, toMeetingPct: 20, range: 'All time' },
  };
};
const LEAD = {
  key: 'L00000000000', name: 'Rita Lead', company: 'Rita Shop', email: 'rita@shop.test', campaign: CAMPAIGN, linkedin: 'https://linkedin.com/in/rita-lead', phone: '', address: '',
  message: 'Yes, send it over.', date: '2026-11-29T20:05:00Z', stage: 'New Interested', bookedOn: '', feedback: [], deal: null, canFeedback: false, feedbackDue: false, canCloseDeal: true,
  conversation: [
    { who: 'us', at: '2026-11-28T14:00:00Z', body: 'Hi Rita,\n\nWant the free page?' },
    { who: 'them', at: '2026-11-29T20:05:00Z', body: 'Yes, send it over.\nThanks,\nRita' },
  ],
  choices: { status: ['Qualified'], deal: ['Monthly Retainer'], stage: ['New Interested', 'In Conversation', 'Booked Meeting', 'Completed Meeting', 'Closed Deal', 'Closed -- Not Moving Forward', 'Lost'] },
};
const NOTES = [{ key: 'NoteKey0000A', title: 'New interested lead', message: 'Rita Lead replied.', kind: 'Lead', date: '2026-11-29T20:05:00Z' }, { key: 'NoteKey0000B', title: 'Campaign live', message: '', kind: 'Campaign', date: '2026-11-28T10:00:00Z' }];

async function open({ device, path }) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const posted = []; const moved = {};
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON?.() ?? null; posted.push({ p, body });
      const m = /^\/portal\/lead\/([A-Za-z0-9_-]{12})\/stage$/.exec(p); if (m && body?.stage) moved[m[1]] = body.stage;
      return ok({ ok: true });
    }
    if (p === '/portal/session') return ok(session());
    if (p === '/portal/home') return ok(home());
    if (p === '/portal/pipeline') return ok(pipeline(moved));
    if (p === '/portal/lead/L00000000000') return ok(LEAD);
    if (p === '/portal/notifications') return ok({ items: NOTES, readAt: new Date().toISOString() });
    if (p === '/portal/notify-prefs') return ok({ types: ['Interested lead', 'Meeting booked', 'Campaign needs your review / created', 'Campaign status updates', 'Daily summary', 'New task for you', 'New document', 'Weekly report'].map((label, i) => ({ key: `k${i}`, label, sub: '', channels: { sms: false, email: false, slack: true } })), channels: [{ key: 'sms', label: 'Text', available: false, note: 'Coming soon' }, { key: 'email', label: 'Email', available: true, note: '' }, { key: 'slack', label: 'Slack', available: true, note: 'Your shared channel with us' }], email: 'pat@x.test', saved: false, updatedAt: null, canChange: true });
    if (p === '/auth/config') return ok({ google: false, portal: true });
    return ok({});
  });
  await page.goto(`${BASE}${path}`);
  return { context, page, errors, posted };
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

for (const device of [null, 'iPhone 13']) {
  const L = device ? 'phone' : 'desktop';
  // 1. Leads: the cards and the totals strip.
  {
    const { context, page, errors, posted } = await open({ device, path: '/hq/portal.html#/leads' });
    await page.getByText('Interested → meeting').waitFor({ timeout: 6000 });
    await wait(300);
    await page.screenshot({ path: `${SHOTS}/${L}-leads.png`, fullPage: true });
    check(await page.getByText('20%', { exact: true }).isVisible(), `${L}: "Interested → meeting" 20%`);
    check(!(await page.getByText('Interested % of replies').count()), `${L}: no "Interested % of replies"`);
    check(await page.getByText('All time', { exact: true }).first().isVisible() && !(await page.getByText('last 12 months').count()), `${L}: totals say All time`);
    const card = page.getByRole('button', { name: /^Lead 0,/ }).first();
    const text = (await card.innerText()).replace(/\s+/g, ' ');
    check(text.includes('Lead 0') && text.includes('DTC Consumer Brands') && !text.includes('[Human Marketing]') && /Nov 29, \d{1,2}:05/.test(text), `${L}: card = name, campaign, last reply date and time (${text.slice(0, 90)}…)`);
    check(!text.includes('Hidden Company'), `${L}: nothing else on the card (no company)`);
    if (!device) {
      // Drag Lead 0 (New interested) to In conversation.
      check((await card.getAttribute('draggable')) === 'true', `${L}: cards are draggable on a computer`);
      await card.dragTo(page.locator('section[data-col="talking"]'));
      await wait(400);
      const w = posted.find((x) => x.p === '/portal/lead/L00000000000/stage');
      check(!!w && w.body?.stage === 'In Conversation', `${L}: drop on "In conversation" writes Pipeline Stage In Conversation (${JSON.stringify(w?.body)})`);
      check(await page.locator('section[data-col="talking"]').getByRole('button', { name: /^Lead 0,/ }).count() === 1, `${L}: the card moved to its new column`);
      await page.screenshot({ path: `${SHOTS}/${L}-leads-dragged.png`, fullPage: true });
    } else {
      check((await page.getByRole('tabpanel').getByRole('button', { name: /^Lead 0,/ }).getAttribute('draggable')) !== 'true', `${L}: no drag on the phone (tap → stage menu)`);
    }
    check(await noSideScroll(page), `${L}: no sideways scroll`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
  // 2. The lead page.
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/lead/L00000000000' });
    await page.getByRole('heading', { name: 'Rita Lead' }).waitFor({ timeout: 6000 });
    await wait(300);
    await page.screenshot({ path: `${SHOTS}/${L}-lead.png`, fullPage: true });
    const y = async (loc) => ((await loc.first().boundingBox()) ?? { y: -1 }).y;
    const nameY = await y(page.getByRole('heading', { name: 'Rita Lead' }));
    const companyY = await y(page.getByText('Rita Shop', { exact: true }));
    check(nameY >= 0 && companyY > nameY, `${L}: the name, then the company under it`);
    check(await page.getByRole('link', { name: 'rita@shop.test' }).isVisible() && await page.getByRole('link', { name: /linkedin\.com\/in\/rita-lead/ }).isVisible(), `${L}: email and LinkedIn shown`);
    check(!(await page.getByText('Phone', { exact: true }).count()) && !(await page.getByText('Address', { exact: true }).count()), `${L}: empty phone / address hidden`);
    check(await page.getByText(/^Replied Nov 29, \d{1,2}:05/).isVisible(), `${L}: "Replied <date time>"`);
    const deal = page.getByRole('button', { name: 'Report closed deal' }).first();
    check(await deal.isVisible(), `${L}: Report closed deal`);
    const us = await y(page.getByText('Want the free page?'));
    const them = await y(page.getByText('Thanks,', { exact: false }).last());
    check(us > 0 && them > us && (await y(deal)) < us, `${L}: actions, then the conversation, what we said above what they said (newest at the bottom)`);
    check(await page.getByText('Our reply').first().isVisible() && await page.getByText('Prospect').first().isVisible(), `${L}: HQ thread labels (Our reply / Prospect)`);
    check(await noSideScroll(page), `${L}: no sideways scroll`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
  // 3. Home: emails per meeting; calls with Dulcy.
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/home' });
    await page.getByText('Is it working?').waitFor({ timeout: 6000 });
    await wait(300);
    await page.screenshot({ path: `${SHOTS}/${L}-home.png`, fullPage: true });
    check(await page.getByText('1 meeting per 1,240 emails').isVisible() && await page.getByText('Emails per meeting').isVisible(), `${L}: "1 meeting per 1,240 emails"`);
    check(!(await page.getByText(/not booked yet/i).count()), `${L}: no "not booked yet"`);
    check(await page.getByText(/^Next: /).first().isVisible() && await page.getByRole('link', { name: 'Book a strategy call (another)' }).isVisible(), `${L}: booked call = "Next: …" + Book another`);
    const book = page.getByRole('link', { name: 'Book sales training', exact: true });
    check(await book.isVisible() && (await book.getAttribute('href')) === TRAIN, `${L}: training not booked = just Book`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
  // 4. Notifications.
  {
    const { context, page, errors, posted } = await open({ device, path: '/hq/portal.html#/account/notifications' });
    await page.getByText('New interested lead').waitFor({ timeout: 6000 });
    await wait(200);
    await page.screenshot({ path: `${SHOTS}/${L}-notifications.png`, fullPage: true });
    check(!(await page.getByRole('heading', { name: 'Where you get each notification' }).count()), `${L}: only the notifications (settings not on the screen)`);
    const first = (await page.getByText('New interested lead').boundingBox()).y, second = (await page.getByText('Campaign live').boundingBox()).y;
    check(first < second, `${L}: newest first`);
    const gear = await page.getByRole('button', { name: 'Notification settings' }).boundingBox();
    const all = await page.getByRole('button', { name: 'Dismiss all' }).boundingBox();
    check(!!gear && !!all && gear.x < all.x, `${L}: the gear is left of Dismiss all`);
    await page.getByRole('button', { name: 'Dismiss: Campaign live' }).click();
    await wait(300);
    check(posted.some((x) => x.p === '/portal/notification/NoteKey0000B/dismiss') && !(await page.getByText('Campaign live').count()), `${L}: its own X dismisses one`);
    await page.getByRole('button', { name: 'Notification settings' }).click();
    await page.getByRole('heading', { name: 'Where you get each notification' }).waitFor({ timeout: 3000 });
    await page.screenshot({ path: `${SHOTS}/${L}-notification-settings.png`, fullPage: true });
    check(await page.getByRole('heading', { name: 'Where you get each notification' }).isVisible() && !(await page.getByText('New interested lead').count()), `${L}: the gear opens the settings view (in place of the list)`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
