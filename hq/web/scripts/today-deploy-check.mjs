// Browser check for Today (Alex 2026-11-29): (1) "Deploy needed" banner: the phone push came but Today showed
// no banner; (2) Today took 30-45 s and showed nothing until all of it was read.
// The real HQ bundle (built: `npm run build`, served by `vite preview`), every /hq/api call answered here
// (nothing reaches a server). The live stream (EventSource) is replaced by a stand-in the check drives, so
// a "today" change event can be sent at a chosen moment, as the server sends it after the GitHub look.
//   (cd hq/web && npm run build && npx vite preview --port 5182 --strictPort) &
//   node hq/web/scripts/today-deploy-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;

const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5182';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const DEPLOY = {
  running: 'aaaaaaa', main: 'bbbbbbb', aheadBy: 1, changes: 1, summary: 'Claude: 1 change',
  groups: [{ who: 'Claude', count: 1, label: 'Claude: 1 change' }],
  items: [{ who: 'Claude', title: 'Hand-built campaigns launch by themselves', pr: 282, url: 'https://github.com/x/y/pull/282', sha: 'b'.repeat(40), at: '2026-11-29T18:00:00Z' }],
  more: 0, command: 'cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh', compareUrl: 'https://github.com/x/y/compare/a...main', since: '2026-11-29T18:00:00Z', checkedAt: '2026-11-29T18:01:00Z',
};
const NEEDS = { top: [{ key: 'ask:1', kind: 'ask', group: 'now', agent: 'Atlas', title: 'Reply to Pete', why: '', steps: '', action: null, link: null, canDone: true, canSnooze: false, at: '2026-11-29T10:00:00Z' }], counts: { total: 1, now: 1, later: 0 }, errors: [] };
const CAMPAIGNS = { live: 1, agencyPerInterested: 500, agencyPerMeeting: 3400, readAt: '', groups: [{ key: 'well', label: 'Performing well', sub: '', count: 1, campaigns: [] }, { key: 'pace', label: 'On pace', sub: '', count: 0, campaigns: [] }, { key: 'time', label: 'Needs more time', sub: '', count: 0, campaigns: [] }, { key: 'look', label: 'Needs a look', sub: '', count: 0, campaigns: [] }] };
const WEEK = { thisWeek: { from: '2026-11-23', to: '2026-11-29', label: '11/23–11/29', interested: 4, booked: 1, sent: 900 }, lastWeek: { from: '2026-11-16', to: '2026-11-22', label: '11/16–11/22', interested: 3, booked: 1, sent: 800 }, sentNote: 'Emails sent: EmailBison' };
const today = (over = {}) => ({ brief: { title: 'Brief A', body: '**Top 3:** 1. one', created: '2026-11-29T12:00:00Z', dryRun: false }, team: [], decisions: {}, needs: NEEDS, campaigns: CAMPAIGNS, week: WEEK, activity: [], reports: [], blockErrors: [], pending: [], asOf: '2026-11-29T18:00:00Z', ...over });

/**
 * One page. todayAnswers: a list of { ms, body } used in order (the last one repeats); deploy(): what
 * GET /deploy answers now. role: owner | member.
 */
async function open({ device, todayAnswers, deploy, role = 'owner' }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const asked = { today: 0, deploy: 0 };
  await context.route('**/hq/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname.replace('/hq/api', '');
    const ok = (body, ms = 0) => wait(ms).then(() => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role } });
    if (p === '/today') { const a = todayAnswers[Math.min(asked.today, todayAnswers.length - 1)]; asked.today++; return ok(a.body, a.ms); }
    if (p === '/deploy') { asked.deploy++; if (role !== 'owner') return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"owner only"}' }); return ok({ deploy: deploy() }); }
    if (p === '/badges') return ok({});
    return ok({});
  });
  // The live stream, driven by the check: window.__live(type, data) sends one event to every open stream.
  await page.addInitScript(() => {
    const streams = [];
    class FakeES extends EventTarget {
      constructor(url) { super(); this.url = url; this.readyState = 1; streams.push(this); setTimeout(() => this.dispatchEvent(new MessageEvent('ready', { data: '{}' })), 10); }
      close() { this.readyState = 2; }
    }
    FakeES.CONNECTING = 0; FakeES.OPEN = 1; FakeES.CLOSED = 2;
    window.EventSource = FakeES;
    window.__live = (type, data) => { for (const s of streams) if (s.readyState !== 2) s.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); return streams.length; };
    window.__loadedAt = performance.now();
  });
  await page.goto(`${BASE}/hq/#/today`);
  return { context, page, errors, asked };
}
const banner = (page) => page.locator('section[aria-label="Deploy needed"]');

// 1. The banner appears live, without a reload, while Today itself is still loading (slow).
for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  let waiting = null;
  const { context, page, errors, asked } = await open({ device, todayAnswers: [{ ms: 9_000, body: today() }], deploy: () => waiting });
  await page.getByText(/Good (morning|afternoon|evening), Alex\./).waitFor({ timeout: 10_000 });
  await wait(800);
  check(!(await banner(page).isVisible()), `${label}: no banner while nothing waits`);
  const marker = await page.evaluate(() => window.__loadedAt);
  waiting = DEPLOY; // the GitHub look stores the batch, the server says "today changed"
  const t0 = Date.now();
  await page.evaluate(() => window.__live('change', { topic: 'today' }));
  await banner(page).waitFor({ timeout: 3_000 }).catch(() => undefined);
  const ms = Date.now() - t0;
  check(await banner(page).isVisible(), `${label}: the banner appears ${ms} ms after the live event`);
  check(ms < 2_000, `${label}: within 2 s of the event (Today's own answer takes 9 s here)`);
  check(await banner(page).getByText('Deploy needed: 1 change waiting').isVisible(), `${label}: it says "Deploy needed: 1 change waiting"`);
  check(await page.getByRole('status', { name: 'Loading' }).isVisible(), `${label}: Today's other sections are still loading (the banner did not wait for them)`);
  check(await page.evaluate((m) => window.__loadedAt === m, marker), `${label}: no page reload`);
  check(asked.deploy >= 2, `${label}: the banner asked /deploy itself (${asked.deploy}×)`);
  // After a deploy the batch is gone; the next event hides it.
  waiting = null;
  await page.evaluate(() => window.__live('change', { topic: 'needs' }));
  await wait(1_200);
  check(!(await banner(page).isVisible()), `${label}: gone after the deploy`);
  check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
  await context.close();
}

// 2. Waiting already when Today opens: the banner shows at once, before Today's slow answer.
{
  const { context, page } = await open({ todayAnswers: [{ ms: 9_000, body: today() }], deploy: () => DEPLOY });
  await page.getByText(/Good (morning|afternoon|evening), Alex\./).waitFor({ timeout: 10_000 });
  const ok = await banner(page).waitFor({ timeout: 2_000 }).then(() => true, () => false);
  check(ok, 'already waiting: the banner shows within 2 s of opening, Today still loading');
  await context.close();
}

// 3. A member never sees it (and the page does not break on the 403).
{
  const { context, page, errors, asked } = await open({ role: 'member', todayAnswers: [{ ms: 100, body: today() }], deploy: () => DEPLOY });
  await page.getByText('Brief A').waitFor({ timeout: 10_000 });
  await page.evaluate(() => window.__live('change', { topic: 'today' }));
  await wait(1_000);
  check(!(await banner(page).isVisible()), 'member: no banner');
  check(asked.deploy === 0, 'member: never asks /deploy');
  check(!errors.length, `member: no page errors ${errors.join(' | ')}`);
  await context.close();
}

// 4. Progressive Today: a part still being read shows its own skeleton; the rest is there; it fills in live.
{
  const { context, page } = await open({
    todayAnswers: [
      { ms: 300, body: today({ campaigns: null, week: null, pending: ['campaigns', 'week'] }) },
      { ms: 100, body: today() },
    ],
    deploy: () => null,
  });
  await page.getByText('Reply to Pete').waitFor({ timeout: 5_000 });
  check(await page.getByRole('status', { name: 'Loading the campaigns' }).isVisible(), 'pending: the Campaigns section shows its own skeleton');
  check(await page.getByRole('status', { name: "Loading this week's numbers" }).isVisible(), 'pending: This week shows its own skeleton');
  check(await page.getByText('Reply to Pete').isVisible() && await page.getByText('Brief A').isVisible(), 'pending: Do now and the brief show already');
  await page.evaluate(() => window.__live('change', { topic: 'today' }));
  const filled = await page.getByText('Performing well').first().waitFor({ timeout: 5_000 }).then(() => true, () => false);
  check(filled, 'pending: the campaigns fill in after the live event');
  check(!(await page.getByRole('status', { name: 'Loading the campaigns' }).isVisible()), 'pending: skeleton gone');
  await context.close();
}

// 5. An older, slower answer never replaces a newer one.
{
  const { context, page } = await open({
    todayAnswers: [
      { ms: 6_000, body: today({ brief: { title: 'Old copy', body: 'x', created: '2026-11-29T12:00:00Z', dryRun: false } }) },
      { ms: 200, body: today({ brief: { title: 'New copy', body: 'y', created: '2026-11-29T12:05:00Z', dryRun: false } }) },
    ],
    deploy: () => null,
  });
  await page.getByText(/Good (morning|afternoon|evening), Alex\./).waitFor({ timeout: 10_000 });
  await wait(300);
  await page.evaluate(() => window.__live('change', { topic: 'decisions' }));
  await wait(7_500); // the second answer (asked 3 s after the event) lands at ~3.5 s, the first at 6 s
  check(await page.getByText('New copy').isVisible() && !(await page.getByText('Old copy').isVisible()), 'out of order: the newer answer stays');
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
