// Browser check for the HQ fixes from Alex's live test (2026-11-30), desktop and iPhone 13, screenshots at scale 1:
//   • Inbox → Stats: the top "Meetings booked" equals the "Emails per meeting" breakdown, EmailBison reply times,
//     "Computed … (every 5 minutes)", and a centered loading bar with real progress while the numbers load.
//   • To-do (#/needs): the Yesterday / Today / Tomorrow tabs are centered, ‹ › go back or ahead any day (#/needs/<date>,
//     /needs?date=), "Back to today"; the Airtable PM tasks are part of the one list (no "Tasks due" block, never twice),
//     with Not mine (Done in Airtable with a note, every copy).
//   • Today: no separate Tasks due block; parts still loading show the centered bar with "N of 5 parts".
// The real HQ bundle (`npm run build`, served by `vite preview`); every /hq/api call is answered here with fake data.
//   (cd hq/web && npm run build && npx vite preview --port 5193 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5193 node hq/web/scripts/stats-tasks-check.mjs [out-dir]
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = `${process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5193'}/hq`;
const OUT = process.argv[2] ?? 'shots';
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const day = (n) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const STATS = {
  period: 30, client: '', from: '', to: '',
  received: { messages: 214, conversations: 187 }, positive: { conversations: 41, pctOfConversations: 21.9 },
  sent: { total: 96, person: 9, auto: 52, approved: 35, byHand: 0, inBison: 61, byWho: [
    { by: 'Echo (auto-send)', who: 'auto', count: 52 }, { by: 'Josh', who: 'approved', count: 21 }, { by: 'Alex', who: 'approved', count: 9 }, { by: 'Slack', who: 'approved', count: 5 }, { by: 'Josh', who: 'person', count: 6 }, { by: 'Alex', who: 'person', count: 3 }] },
  awaiting: { first: 3, next: 2, oldestFirstAt: '', oldestFirstMin: 200, oldestProspect: 'Dana Reyes', oldestClient: 'Human Marketing' },
  speed: { measured: 44, answered: 41, waiting: 3, medianMin: 14.5, avgMin: 63.2, within15: 22, within60: 33, pct15: 50, pct60: 75, byHand: 0, fromBison: 41 },
  meetings: { booked: 20, noDate: 0, touches: 46, touchesPerMeeting: 2.3, withoutSends: 2, fromDay: day(-29), toDay: today },
  threads: { read: 312, of: 340 },
  unknown: ['28 of 340 conversations are not read from EmailBison yet (the history is read 60 at a time, every 5 minutes): their speed uses HQ\'s send log until then.'],
  clients: [{ key: 'humanmarketing', name: 'Human Marketing' }, { key: 'twotreesppc', name: 'TwoTreesPPC' }, { key: 'dulcy', name: 'Dulcy' }],
  readAt: new Date().toISOString(), computedAt: new Date(Date.now() - 90_000).toISOString(),
};
const EMAILS = { period: 30, client: '', from: day(-29), to: today, sent: 48210, interested: 87, meetings: 20, perInterested: 554, perMeeting: 2411, clients: 5, unknown: [], readAt: new Date().toISOString(), computedAt: new Date().toISOString() };
const ITEMS = [
  { key: 'ask:1', kind: 'ask', group: 'now', agent: 'Atlas', title: 'Reply to Pete about Twenty West', todo: 'Answer his email', why: 'He asked twice', steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '' },
  { key: 'pm:rec00000000000007', kind: 'pmtask', group: 'later', agent: 'Tasks', icon: 'check', title: 'Submit Payroll', todo: 'Do it, then press Done (it is ticked in Airtable).', why: `Due ${Number(day(1).slice(5, 7))}/${Number(day(1).slice(8))} · Ledger reminds you · in Airtable 2 times`, steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '', money: true, pm: { ids: ['rec00000000000007', 'rec00000000000008'], due: day(1), client: '', copies: 2, notMine: false } },
  { key: 'pm:rec00000000000002', kind: 'pmtask', group: 'now', agent: 'Tasks', icon: 'check', title: "Prepare Youssef's slide presentation", todo: 'Do it, then press Done (it is ticked in Airtable).', why: 'Overdue 13 d', steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '', pm: { ids: ['rec00000000000002'], due: day(-13), client: '', copies: 1, notMine: false } },
];
const PM = { matched: true, hidden: 4, alerts: 99, byAgent: { Atlas: 93, Echo: 6 }, airtableUrl: 'https://airtable.com/appxqINt5XKw7a76A/tblRBxm2N53331mIm' };
const NEEDS = { day: 'today', date: today, items: ITEMS, counts: { total: ITEMS.length, now: 2, later: 1 }, errors: [], pm: PM };
const TODAY = { brief: { title: 'Brief', body: '**Top 3:** 1. one', created: new Date().toISOString(), dryRun: false }, team: [], decisions: {}, needs: { top: ITEMS, counts: NEEDS.counts, errors: [] }, campaigns: null, week: null, activity: [], reports: [], blockErrors: [], pending: ['campaigns', 'week'], asOf: new Date().toISOString() };

async function open(device, { slowStats = 0 } = {}) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; const posts = []; const needsAsked = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (route.request().method() === 'POST') { posts.push(p); return ok({ ok: true }); }
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/inbox/stats') { if (slowStats) await wait(slowStats); return ok({ ...STATS, period: Number(u.searchParams.get('period')) || 30 }); }
    if (p === '/inbox/stats/emails') { if (slowStats) await wait(slowStats * 2); return ok(EMAILS); }
    if (p === '/today') return ok(TODAY);
    if (p === '/needs') {
      const date = u.searchParams.get('date') ?? today; needsAsked.push(date);
      if (date === today) return ok(NEEDS);
      return ok({ day: date < today ? (date === day(-1) ? 'yesterday' : 'date') : (date === day(1) ? 'tomorrow' : 'date'), date, items: [], counts: { total: 0, now: 0, later: 0 }, errors: [], pm: date > today ? PM : undefined });
    }
    if (p === '/inbox') return ok({ replierClients: [] });
    return ok({});
  });
  await page.addInitScript(() => { class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() {} } window.EventSource = FakeES; });
  return { context, page, errors, posts, needsAsked };
}
const centerX = async (loc) => { const b = await loc.boundingBox(); return b ? b.x + b.width / 2 : NaN; };

for (const [name, device] of [['desktop', null], ['iphone', 'iPhone 13']]) {
  // ---------- Stats: the loading bar, then the numbers ----------
  {
    const { context, page, errors } = await open(device, { slowStats: 1200 });
    await page.goto(`${BASE}/#/inbox/stats`);
    const bar = page.getByRole('progressbar', { name: 'Reading the reply numbers' });
    await bar.waitFor({ timeout: 5000 });
    check(await bar.isVisible(), `${name}: stats: a loading bar while the numbers load`);
    const main = page.locator('main').first();
    const off = Math.abs((await centerX(bar)) - (await centerX(main)));
    check(off < 24, `${name}: stats: the loading bar is centered (${Math.round(off)} px off)`);
    check(/of 2 parts/.test(await bar.innerText()), `${name}: stats: real progress (parts loaded of 2)`);
    await page.screenshot({ path: `${OUT}/stats-loading-${name}.png` });
    await page.waitForSelector('text=Emails per interested lead');
    await page.getByText('2,411').waitFor({ timeout: 6000 });
    await wait(200);
    await page.screenshot({ path: `${OUT}/stats-${name}.png`, fullPage: true });
    const tile = page.locator('div.rounded-2xl', { hasText: 'Meetings booked' }).first();
    check(/\b20\b/.test(await tile.innerText()), `${name}: stats: Meetings booked shows 20`);
    check(await page.getByText(/48,210 emails ÷ 20 meetings/).isVisible(), `${name}: stats: the breakdown says the same 20`);
    check(await page.getByText(/times from EmailBison \(312 of 340 read\)/).isVisible(), `${name}: stats: reply times from EmailBison`);
    check(await page.getByText('In EmailBison', { exact: true }).isVisible(), `${name}: stats: replies typed in EmailBison counted`);
    check(await page.getByText(/Computed .* \(every 5 minutes\)/).isVisible(), `${name}: stats: says when it was computed`);
    const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(width <= 0, `${name}: stats: no sideways scroll (${width})`);
    check(!errors.length, `${name}: stats: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // ---------- To-do: centered tabs, arrows, one list ----------
  {
    const { context, page, errors, posts, needsAsked } = await open(device);
    await page.goto(`${BASE}/#/needs`);
    await page.getByText('Reply to Pete about Twenty West').waitFor({ timeout: 5000 });
    await wait(200);
    await page.screenshot({ path: `${OUT}/needs-${name}.png`, fullPage: true });
    const tabs = page.getByRole('tablist', { name: 'Day' });
    const main = page.locator('main').first();
    const off = Math.abs((await centerX(tabs)) - (await centerX(main)));
    check(off < 24, `${name}: to-do: the day tabs are centered (${Math.round(off)} px off)`);
    check(await page.getByRole('button', { name: 'Previous day' }).isVisible() && await page.getByRole('button', { name: 'Next day' }).isVisible(), `${name}: to-do: ‹ › arrows`);
    check(await page.getByText('Tasks due', { exact: true }).count() === 0, `${name}: to-do: no separate Tasks due block`);
    check(await page.getByText('Submit Payroll', { exact: true }).count() === 1, `${name}: to-do: a PM task once (copies merged)`);
    check(await page.getByText(/99 alerts moved to the agents/).isVisible(), `${name}: to-do: the alerts moved to the agents' pages`);
    // Not mine on the payroll card: both copies closed with a note (server side).
    const card = page.locator('article', { hasText: 'Submit Payroll' });
    await card.getByRole('button', { name: 'Not mine' }).click();
    await wait(300);
    check(posts.filter((p) => /\/my-tasks\/rec0+[78]\/notmine/.test(p)).length === 2, `${name}: to-do: Not mine closes every copy in Airtable`);
    // Back two days, then forward to tomorrow.
    await page.getByRole('button', { name: 'Previous day' }).click();
    await page.waitForFunction(() => location.hash === '#/needs/yesterday');
    await page.getByRole('button', { name: 'Previous day' }).click();
    await page.waitForFunction((d) => location.hash === `#/needs/${d}`, day(-2));
    await page.getByText('Back to today').waitFor({ timeout: 5000 });
    check(needsAsked.includes(day(-2)), `${name}: to-do: 2 days back asks /needs?date=${day(-2)}`);
    check(await page.getByText(/2 days ago/).isVisible(), `${name}: to-do: says which day it shows`);
    await page.screenshot({ path: `${OUT}/needs-2-days-back-${name}.png` });
    const off2 = Math.abs((await centerX(tabs)) - (await centerX(main)));
    check(off2 < 24, `${name}: to-do: still centered on another day`);
    await page.getByText('Back to today').click();
    await page.waitForFunction(() => location.hash === '#/needs');
    for (let i = 0; i < 7; i++) await page.getByRole('button', { name: 'Next day' }).click();
    await page.waitForFunction((d) => location.hash === `#/needs/${d}`, day(7));
    await wait(300);
    check(needsAsked.includes(day(7)), `${name}: to-do: a week ahead asks /needs?date=${day(7)}`);
    check(await page.getByText(/in 7 days/).isVisible(), `${name}: to-do: a week ahead`);
    await page.screenshot({ path: `${OUT}/needs-week-ahead-${name}.png` });
    const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(width <= 0, `${name}: to-do: no sideways scroll (${width})`);
    // Today: one list (no Tasks due block), and the parts still loading as a centered bar.
    await page.goto(`${BASE}/#/today`);
    await page.getByText('Reply to Pete about Twenty West').first().waitFor({ timeout: 5000 });
    check(await page.getByText('Tasks due', { exact: true }).count() === 0, `${name}: today: no separate Tasks due block`);
    const tbar = page.getByRole('progressbar', { name: 'Reading the newest numbers' });
    check(await tbar.isVisible() && /3 of 5 parts/.test(await tbar.innerText()), `${name}: today: parts still loading show "3 of 5 parts"`);
    await page.screenshot({ path: `${OUT}/today-${name}.png` });
    check(!errors.length, `${name}: to-do: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
