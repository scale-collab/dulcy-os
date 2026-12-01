// Browser check for Alex's final portal walkthrough (2026-12-01), desktop (1280) and iPhone 13 (390), mocked API:
//   1. the lead page: job title and company under the name, then Job title · Company · Company address · Phone (empty ones hidden);
//   2. Onboarding answers: the live form's sections in order, question (small, muted) and answer (its own block) distinct;
//   3. Notifications: a visible Dismiss (X) and a View button on every row (no hover), View / a tap on the row opens the
//      lead; the settings: Text · Email · Slack per type, the portal always. Text (2026-12-01): on the desktop run the
//      server can text (Text on → "Mobile number" input → Save); on the phone run it cannot ("Text not set up yet", disabled).
// Screenshots (deviceScaleFactor 1) go to SHOTS (default /tmp/portal-final1201).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   node hq/web/scripts/portal-final1201-check.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5183';
const SHOTS = process.env.SHOTS ?? '/tmp/portal-final1201';
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const session = () => ({
  user: { email: 'pat@social.test', name: 'Pat Doe', role: 'client' }, client: { name: 'Dulcy' },
  channels: { email: true, linkedin: false, aiCaller: false, directMail: false },
  go: { meeting: 'https://calendly.com/x', training: '', esp: 'https://send.dulcy.io/', partnership: 'https://x.test/', contact: 'scale@dulcy.io' },
  badges: { unread: 3, tasks: 0, review: 0, feedback: 0, needs: 0 },
});
const LEAD = {
  key: 'LeadAnne000A', name: 'Anne Brown', title: 'Owner', company: 'Brown Bakery', address: '12 Main St, Austin, TX 78701', email: 'anne@brown.test', campaign: 'DTC Bakeries',
  linkedin: 'https://linkedin.com/in/anne-brown', phone: '+1 512 555 0100', message: 'Yes please.', date: '2026-11-30T21:57:00Z', stage: 'New Interested', bookedOn: '',
  feedback: [], deal: null, canFeedback: false, feedbackDue: false, canCloseDeal: true,
  conversation: [{ who: 'us', at: '2026-11-29T14:00:00Z', body: 'Hi Anne' }, { who: 'them', at: '2026-11-30T21:57:00Z', body: 'Yes please.' }],
  choices: { status: ['Qualified'], deal: ['Monthly Retainer'], stage: ['New Interested', 'In Conversation'] },
};
const BARE = { ...LEAD, key: 'LeadManish0A', name: 'Manish Rai', title: '', company: 'The Social Track', address: '', phone: '' };
const CAMPAIGN = { key: 'CampKey0000A', name: 'DTC Bakeries', state: 'review', label: 'Waiting for your approval', group: 'approval', contacted: 0, sent: 0, replies: 0, interested: 0, booked: 0, deliverability: null, launch: '', started: '', finished: '', approach: 'Email', thesis: 'Bakeries want more orders.', targeting: [], emails: [{ step: 1, subject: 'quick idea', body: 'Hi' }], answer: { feedback: '', changes: '', comments: '', context: '' }, canReview: true, choices: { feedback: ['Approve Campaign', 'Request Changes'], changes: ['Copy'], targeting: [] } };
const SECTIONS = ['Basic Info', 'Calendar Questions', 'Offer, Fulfillment & Results', 'Proof & Assets', 'Your Ideal Client', 'Goals & Expectations'];
const q = (key, label, group, value, kind = 'text') => ({ key, label, group, kind, choices: [], value });
const ONB = {
  ready: true, sections: SECTIONS.map((title) => ({ title, count: 1 })),
  fields: [
    q('company', 'Company Name', 'Basic Info', 'The Social Track'),
    q('hasCalendar', 'Do you have a link to book meetings?', 'Calendar Questions', 'Yes', 'select'),
    q('sell', 'What EXACTLY do you sell?', 'Offer, Fulfillment & Results', 'Social media management for B2B founders.\nThree posts a week.', 'long'),
    q('interviews', 'Client Interviews/Testimonials/Case Studies', 'Proof & Assets', '', 'long'),
    { ...q('prospectList', "Do you have a list of prospects/old leads that you'd like for us to start with?", 'Your Ideal Client', '', 'files'), files: [{ name: 'leads.csv', href: 'https://dl.example.test/leads.csv' }] },
    q('crm', 'Which CRM are you using?', 'Goals & Expectations', 'Hubspot', 'select'),
  ],
};
const NOTES = [
  { key: 'NoteLead000A', title: 'New Interested Lead - Anne Brown (Email)', message: 'Good news — a new interested lead.', kind: 'Lead', date: '2026-11-30T21:57:00Z', open: { path: 'lead/LeadAnne000A', label: 'View lead' } },
  { key: 'NoteCamp000B', title: 'Campaign Status Updated - DTC Bakeries', message: 'Your campaign status is now Draft.', kind: 'Campaign', date: '2026-11-30T20:00:00Z', open: { path: 'campaign/CampKey0000A/review', label: 'Review campaign' } },
  { key: 'NoteSys0000C', title: 'Investment Failed', message: '', kind: 'System', date: '2026-11-29T10:00:00Z', open: null },
];
const TYPES = ['Interested lead', 'Meeting booked', 'Campaign needs your review / created', 'Campaign status updates', 'Daily summary', 'New task for you', 'New document', 'Weekly report'];
let smsAvailable = true; let mobile = '';
const prefs = (changed = {}) => ({
  types: TYPES.map((label, i) => ({ key: `k${i}`, label, sub: 'When it happens.', channels: { sms: false, email: false, slack: true, ...(changed[`k${i}`] ?? {}) } })),
  channels: [{ key: 'sms', label: 'Text', available: smsAvailable, note: smsAvailable ? 'To your mobile' : 'Text not set up yet' }, { key: 'email', label: 'Email', available: true, note: '' }, { key: 'slack', label: 'Slack', available: true, note: 'Your shared channel with us' }],
  email: 'pat@social.test', mobile, saved: true, updatedAt: null, canChange: true,
});

async function open({ device, path }) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const posted = []; const changed = {};
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON?.() ?? null; posted.push({ p, body });
      if (p === '/portal/notify-prefs') {
        for (const [k, v] of Object.entries(body.prefs ?? {})) changed[k] = { ...(changed[k] ?? {}), ...v };
        if ('mobile' in body) mobile = body.mobile ? '(555) 234-5678' : '';
        return ok({ ok: true, ...prefs(changed) });
      }
      return ok({ ok: true });
    }
    if (p === '/portal/session') return ok(session());
    if (p === '/portal/lead/LeadAnne000A') return ok(LEAD);
    if (p === '/portal/lead/LeadManish0A') return ok(BARE);
    if (p === '/portal/onboarding') return ok(ONB);
    if (p === '/portal/campaign/CampKey0000A') return ok(CAMPAIGN);
    if (p === '/portal/notifications') return ok({ items: NOTES, readAt: new Date().toISOString() });
    if (p === '/portal/notify-prefs') return ok(prefs(changed));
    if (p === '/auth/config') return ok({ google: false, portal: true });
    return ok({});
  });
  await page.goto(`${BASE}${path}`);
  return { context, page, errors, posted };
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const dd = (page, label) => page.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd[1]');

for (const device of [null, 'iPhone 13']) {
  const L = device ? 'phone' : 'desktop';
  smsAvailable = !device; mobile = '';
  // 1. The lead page.
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/lead/LeadAnne000A' });
    await page.getByRole('heading', { name: 'Anne Brown' }).waitFor({ timeout: 6000 });
    await wait(200);
    await page.screenshot({ path: `${SHOTS}/${L}-lead.png`, fullPage: true });
    check(await page.getByText('Owner · Brown Bakery', { exact: true }).isVisible(), `${L}: job title and company right under the name`);
    check((await dd(page, 'Job title').innerText()) === 'Owner', `${L}: Job title row`);
    check((await dd(page, 'Company address').innerText()) === '12 Main St, Austin, TX 78701', `${L}: Company address row`);
    check((await dd(page, 'Phone').innerText()).includes('+1 512 555 0100') && (await page.getByRole('link', { name: /\+1 512 555 0100/ }).getAttribute('href')) === 'tel:+15125550100', `${L}: phone (tap to call)`);
    check(await page.locator('dt', { hasText: 'Email' }).isVisible() && await page.locator('dt', { hasText: 'LinkedIn' }).isVisible() && await page.locator('dt', { hasText: 'Campaign' }).isVisible(), `${L}: email, LinkedIn and campaign still there`);
    const order = await page.locator('dl dt').allInnerTexts();
    check(order.slice(0, 3).join('|') === 'Job title|Company|Company address', `${L}: order Job title, Company, Company address (${order.join(', ')})`);
    check(await noSideScroll(page), `${L}: no sideways scroll`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
  {
    const { context, page } = await open({ device, path: '/hq/portal.html#/lead/LeadManish0A' });
    await page.getByRole('heading', { name: 'Manish Rai' }).waitFor({ timeout: 6000 });
    check(!(await page.locator('dt', { hasText: 'Job title' }).count()) && !(await page.locator('dt', { hasText: 'Company address' }).count()) && !(await page.locator('dt', { hasText: 'Phone' }).count()), `${L}: empty title / address / phone hidden (Manish Rai)`);
    check(await page.getByText('The Social Track', { exact: true }).first().isVisible(), `${L}: the company still shows`);
    await context.close();
  }
  // 2. Onboarding answers.
  {
    const { context, page, errors } = await open({ device, path: '/hq/portal.html#/account/onboarding' });
    await page.getByText('What EXACTLY do you sell?').waitFor({ timeout: 6000 });
    await wait(200);
    await page.screenshot({ path: `${SHOTS}/${L}-onboarding.png`, fullPage: true });
    const heads = await page.getByRole('dialog').locator('h2').allInnerTexts();
    const shown = SECTIONS.filter((x) => heads.includes(x));
    check(shown.join('|') === SECTIONS.join('|'), `${L}: the form's sections in order (${heads.join(', ')})`);
    const st = await page.evaluate(() => {
      const dt = [...document.querySelectorAll('dt')].find((x) => x.textContent === 'What EXACTLY do you sell?');
      const ddEl = dt?.nextElementSibling; if (!dt || !ddEl) return null;
      const a = getComputedStyle(dt), b = getComputedStyle(ddEl);
      return { qSize: parseFloat(a.fontSize), aSize: parseFloat(b.fontSize), qColor: a.color, aColor: b.color, aWeight: b.fontWeight, aBg: b.backgroundColor, gap: ddEl.getBoundingClientRect().top - dt.getBoundingClientRect().bottom, aText: ddEl.textContent };
    });
    check(!!st && st.qSize < st.aSize && st.qColor !== st.aColor, `${L}: the question is smaller and muted (${st?.qSize}px vs ${st?.aSize}px)`);
    check(!!st && Number(st.aWeight) === 400 && st.aBg !== 'rgba(0, 0, 0, 0)' && st.gap >= 4, `${L}: the answer is normal weight, in its own block, with space (${st?.aWeight}, ${st?.aBg}, gap ${st?.gap})`);
    check(!!st && st.aText.includes('Social media management for B2B founders.\nThree posts a week.'), `${L}: line breaks kept`);
    check(!(await page.getByText('recently funded').count()) && !(await page.getByText('Suggested domains').count()), `${L}: no old or internal questions`);
    check(await page.getByRole('link', { name: 'leads.csv' }).isVisible(), `${L}: the prospect list file`);
    check(await noSideScroll(page), `${L}: no sideways scroll`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
  // 3. Notifications: X and View, then the settings.
  {
    const { context, page, errors, posted } = await open({ device, path: '/hq/portal.html#/account/notifications' });
    await page.getByText('New Interested Lead - Anne Brown (Email)').waitFor({ timeout: 6000 });
    await wait(200);
    await page.screenshot({ path: `${SHOTS}/${L}-notifications.png`, fullPage: true });
    for (const n of NOTES) {
      const x = page.getByRole('button', { name: `Dismiss: ${n.title}` });
      const box = await x.boundingBox();
      check(!!box && box.width >= 40 && box.height >= 40 && await x.isVisible(), `${L}: "${n.title.slice(0, 26)}…" has a visible X (no hover), ${box ? `${Math.round(box.width)}×${Math.round(box.height)}` : 'none'}`);
    }
    const border = await page.getByRole('button', { name: `Dismiss: ${NOTES[0].title}` }).evaluate((el) => getComputedStyle(el).borderTopWidth);
    check(parseFloat(border) >= 1, `${L}: the X has a border (looks like a button)`);
    check(await page.getByRole('button', { name: 'View lead', exact: true }).isVisible() && await page.getByRole('button', { name: 'Review campaign', exact: true }).isVisible(), `${L}: View buttons (View lead, Review campaign)`);
    check(!(await page.locator('[aria-label^="View"][aria-label*="Investment Failed"]').count()), `${L}: nothing to open = no View`);
    await page.getByRole('button', { name: 'View lead', exact: true }).click();
    await page.getByRole('heading', { name: 'Anne Brown' }).waitFor({ timeout: 4000 });
    check((await page.evaluate(() => location.hash)) === '#/lead/LeadAnne000A', `${L}: View opens that lead`);
    await page.goBack(); await page.getByText('Campaign Status Updated - DTC Bakeries').waitFor({ timeout: 4000 });
    await page.getByRole('button', { name: 'Review campaign: Campaign Status Updated - DTC Bakeries' }).click();
    await wait(300);
    check((await page.evaluate(() => location.hash)) === '#/campaign/CampKey0000A/review', `${L}: a tap on the row opens the campaign's review page`);
    await page.evaluate(() => { location.hash = '#/account/notifications'; }); await page.getByText('Investment Failed').waitFor({ timeout: 4000 });
    await page.getByRole('button', { name: 'Dismiss: Investment Failed' }).click();
    await wait(300);
    check(posted.some((x) => x.p === '/portal/notification/NoteSys0000C/dismiss') && !(await page.getByText('Investment Failed').count()), `${L}: X dismisses that one`);
    // Settings.
    await page.getByRole('button', { name: 'Notification settings' }).click();
    await page.getByRole('heading', { name: 'Where you get each notification' }).waitFor({ timeout: 4000 });
    await wait(200);
    await page.screenshot({ path: `${SHOTS}/${L}-notification-settings.png`, fullPage: true });
    check((await page.getByRole('checkbox').count()) === 24, `${L}: 8 types × Text / Email / Slack`);
    const sms = page.getByRole('checkbox', { name: /^Interested lead by Text/ });
    check(!(await page.getByText('Coming soon').count()), `${L}: no "Coming soon" anywhere`);
    if (smsAvailable) {
      check(!(await sms.isDisabled()) && !(await page.getByLabel('Mobile number').count()), `${L}: Text can be turned on; no number asked while Text is off everywhere`);
      await sms.click(); await wait(300);
      check((await sms.getAttribute('aria-checked')) === 'true' && await page.getByLabel('Mobile number').isVisible(), `${L}: Text on → "Mobile number" shows`);
      check(await page.getByText('Add your US mobile number to get texts.', { exact: false }).isVisible(), `${L}: says no number = no texts`);
      await page.getByLabel('Mobile number').fill('555-234-5678');
      await page.getByRole('button', { name: 'Save' }).click(); await wait(300);
      check(posted.some((x) => x.p === '/portal/notify-prefs' && x.body?.mobile === '555-234-5678'), `${L}: Save sends the number`);
      check(await page.getByText('Texts go to (555) 234-5678.', { exact: false }).isVisible(), `${L}: shows where texts go`);
      await page.screenshot({ path: `${SHOTS}/${L}-notification-settings-text.png`, fullPage: true });
    } else {
      check(await sms.isDisabled() && await page.getByText('Text not set up yet').first().isVisible(), `${L}: no Twilio on the server: "Text not set up yet", disabled`);
    }
    check(await page.getByRole('img', { name: 'Interested lead in the portal: always' }).isVisible(), `${L}: the portal always`);
    const email = page.getByRole('checkbox', { name: 'Interested lead by Email' });
    check((await email.getAttribute('aria-checked')) === 'false' && (await page.getByRole('checkbox', { name: 'Interested lead by Slack' }).getAttribute('aria-checked')) === 'true', `${L}: defaults Slack on, Email off`);
    await email.click();
    await wait(300);
    const w = posted.find((x) => x.p === '/portal/notify-prefs' && x.body?.prefs?.k0?.email !== undefined);
    check(!!w && JSON.stringify(w.body) === JSON.stringify({ prefs: { k0: { email: true } } }), `${L}: tapping Email saves that one choice (${JSON.stringify(w?.body)})`);
    check((await email.getAttribute('aria-checked')) === 'true', `${L}: Email now on`);
    check(await page.getByText('Email goes to pat@social.test.').isVisible(), `${L}: says where emails go`);
    check(await noSideScroll(page), `${L}: no sideways scroll`);
    check(!errors.length, `${L}: no page errors (${errors.join('; ')})`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
