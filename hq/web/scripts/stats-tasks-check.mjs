// Browser check for Inbox → Stats and the Tasks due block (Alex 2026-11-30), desktop and iPhone 13, screenshots at
// scale 1. The real HQ bundle (`npm run build`, served by `vite preview`); every /hq/api call is answered here with
// fake data (nothing reaches a server).
//   (cd hq/web && npm run build && npx vite preview --port 5191 --strictPort) &
//   node hq/web/scripts/stats-tasks-check.mjs [out-dir]
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5191/hq';
const OUT = process.argv[2] ?? 'shots';
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const day = (n) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const STATS = {
  period: 30, client: '', from: '', to: '',
  received: { messages: 214, conversations: 187 }, positive: { conversations: 41, pctOfConversations: 21.9 },
  sent: { total: 96, person: 9, auto: 52, approved: 35, byHand: 4, byWho: [
    { by: 'Echo (auto-send)', who: 'auto', count: 52 }, { by: 'Josh', who: 'approved', count: 21 }, { by: 'Alex', who: 'approved', count: 9 }, { by: 'Slack', who: 'approved', count: 5 }, { by: 'Josh', who: 'person', count: 6 }, { by: 'Alex', who: 'person', count: 3 }] },
  awaiting: { first: 3, next: 2, oldestFirstAt: '', oldestFirstMin: 200, oldestProspect: 'Dana Reyes', oldestClient: 'Human Marketing' },
  speed: { measured: 44, answered: 41, waiting: 3, medianMin: 14.5, avgMin: 63.2, within15: 22, within60: 33, pct15: 50, pct60: 75, byHand: 4 },
  meetings: { booked: 9, noDate: 1, touches: 23, touchesPerMeeting: 2.6, withoutSends: 2 },
  unknown: ['4 conversations were answered outside HQ (typed in EmailBison): who and when is UNKNOWN.', '2 of 9 meetings had no reply sent through HQ (answered in EmailBison or by the client): their touches are UNKNOWN and count as 0.'],
  clients: [{ key: 'humanmarketing', name: 'Human Marketing' }, { key: 'twotreesppc', name: 'TwoTreesPPC' }, { key: 'dulcy', name: 'Dulcy' }],
  readAt: new Date().toISOString(),
};
const EMAILS = { period: 30, client: '', from: day(-29), to: today, sent: 48210, interested: 87, meetings: 9, perInterested: 554, perMeeting: 5357, clients: 5, unknown: [], readAt: new Date().toISOString() };
const t = (id, name, due, o = {}) => ({ id, name, client: '', due, status: 'In Progress', stage: 'Planning', priority: '', notes: '', assignees: [], touched: '', agent: '', money: false, group: due < today ? 'overdue' : due === today ? 'today' : 'week', old: false, daysLate: 0, ...o });
const TASKS = {
  groups: {
    overdue: [t('rec00000000000001', 'Balance Accounts in Xero', day(-1), { agent: 'Ledger', money: true }), t('rec00000000000002', "Prepare Youssef's slide presentation", day(-13)),
      t('rec00000000000003', 'URGENT: Paused Campaign High Bounce - [KNR Paris] SkinCare and beauty Brands', day(-6), { agent: 'Atlas', client: 'KNR Paris' }),
      t('rec00000000000004', 'Positve Reply Rate Alert - [Dulcy] Influencer Marketing Agencies', day(-3), { agent: 'Atlas' }), t('rec00000000000005', 'Review custom reply spacing', day(-2), { agent: 'Echo' })],
    today: [t('rec00000000000006', 'New Campaign - TwoTreesPPC', today, { agent: 'Atlas', client: 'TwoTreesPPC' })],
    week: [t('rec00000000000007', 'Submit Payroll', day(1), { agent: 'Ledger', money: true }), t('rec00000000000008', 'Submit Payroll', day(1), { agent: 'Ledger', money: true })],
    later: [t('rec00000000000009', 'Later thing', day(20))],
  },
  old: [t('rec00000000000010', 'Old thing', day(-60))],
  counts: { open: 10, mine: 5, agents: 5, old: 1, money: 3, dueNow: 2, byAgent: { Atlas: 3, Echo: 1, Ledger: 3 } },
  matched: true, who: 'Alexander Woung', today, readAt: '', airtableUrl: 'https://airtable.com/appxqINt5XKw7a76A/tblRBxm2N53331mIm',
};
const NEEDS = { items: [{ key: 'ask:1', kind: 'ask', group: 'now', agent: 'Atlas', title: 'Reply to Pete about Twenty West', todo: 'Answer his email', why: 'He asked twice', steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '' }], counts: { total: 1, now: 1, later: 0 }, errors: [] };
const TODAY = { brief: { title: 'Brief', body: '**Top 3:** 1. one', created: new Date().toISOString(), dryRun: false }, team: [], decisions: {}, needs: { top: NEEDS.items, counts: NEEDS.counts, errors: [] }, campaigns: null, week: null, activity: [], reports: [], blockErrors: [], pending: [], asOf: new Date().toISOString() };

async function open(device) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; const posts = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (route.request().method() === 'POST') { posts.push(p); return ok({ ok: true }); }
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/inbox/stats') return ok({ ...STATS, period: Number(u.searchParams.get('period')) || 30 });
    if (p === '/inbox/stats/emails') return ok(EMAILS);
    if (p === '/my-tasks') return ok(TASKS);
    if (p === '/today') return ok(TODAY);
    if (p === '/needs') return ok(NEEDS);
    if (p === '/inbox') return ok({ replierClients: [] });
    return ok({});
  });
  await page.addInitScript(() => { class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() {} } window.EventSource = FakeES; });
  return { context, page, errors, posts };
}

for (const [name, device] of [['desktop', null], ['iphone', 'iPhone 13']]) {
  const { context, page, errors, posts } = await open(device);
  await page.goto(`${BASE}/#/inbox/stats`); await page.waitForSelector('text=Emails per interested lead');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/stats-${name}.png`, fullPage: true });
  check(await page.getByText('Answered within 15 min').isVisible(), `${name}: stats tiles`);
  check(await page.getByText('554').isVisible(), `${name}: emails per interested lead`);
  check(await page.getByRole('button', { name: 'Reply stats' }).isVisible(), `${name}: stats button next to the view switch`);
  const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(width <= 0, `${name}: no sideways scroll on stats (${width})`);
  await page.getByRole('radio', { name: '90 days' }).click();
  check(await page.getByRole('radio', { name: '90 days' }).getAttribute('aria-checked') === 'true', `${name}: period picker`);

  await page.goto(`${BASE}/#/today`); await page.waitForSelector('text=Tasks due');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/today-${name}.png`, fullPage: true });
  check(await page.getByText('Submit Payroll').isVisible(), `${name}: payroll on Today`);
  check((await page.getByText('Submit Payroll').count()) === 1, `${name}: copies merged`);
  check(!(await page.getByText('Old thing').count()), `${name}: old tasks hidden`);
  await page.getByRole('button', { name: /alerts the agents watch/ }).click();
  check(await page.getByText(/Paused Campaign High Bounce/).isVisible(), `${name}: agent alerts open on tap`);
  await page.getByRole('button', { name: 'Done: Submit Payroll' }).click();
  await page.waitForTimeout(200);
  check(posts.filter((p) => /\/my-tasks\/rec0+[78]\/done/.test(p)).length === 2, `${name}: done marks both copies`);
  await page.goto(`${BASE}/#/needs`); await page.waitForSelector('text=Tasks due');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/needs-${name}.png`, fullPage: true });
  check(!errors.length, `${name}: no page errors ${errors.join(' | ')}`);
  await context.close();
}
await browser.close();
process.exit(failed ? 1 : 0);
