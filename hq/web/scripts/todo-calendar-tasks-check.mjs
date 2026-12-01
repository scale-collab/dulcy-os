// Browser check for the To-do fixes from Alex's live review (2026-11-30), desktop and iPhone 13:
//   • The date under the day tabs is a button: it opens a mini calendar; a picked day goes to #/needs/<date> and loads
//     that day (to-do and project tasks); "Today" goes back; days past 60 are off; Escape closes. Phone: a bottom sheet
//     inside the screen with big day cells.
//   • "Project tasks" is back: a clearly visible section UNDER the to-do items (To-do and Today), for the selected day:
//     Overdue · Due today · This week, copies as one, never twice with a to-do item, alerts folded; Done / Not now /
//     Not mine on every copy.
// The real HQ bundle; every /hq/api call is answered here with fake data (nothing real).
//   (cd hq/web && npm run build && npx vite preview --port 5195 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5195 node hq/web/scripts/todo-calendar-tasks-check.mjs [shots-dir]
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';
import fs from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = `${process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5195'}/hq`;
const OUT = process.argv[2] ?? '';
if (OUT) fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name) => { if (OUT) await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }); };

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const day = (n) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const slash = (ymd) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8))}`;
const ITEMS = [
  { key: 'ask:1', kind: 'ask', group: 'now', agent: 'Atlas', title: 'Reply to Pete about Twenty West', todo: 'Answer his email', why: 'He asked twice', steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '' },
  { key: 'ask:2', kind: 'ask', group: 'later', agent: 'Ada', title: 'Approve the GMG plan', todo: 'Open the card', why: 'Atlas is waiting', steps: '', action: null, link: null, canDone: true, canSnooze: true, at: '' },
];
const row = (id, name, due, o = {}) => ({ ids: [id], name, due, client: '', copies: 1, money: false, agent: '', priority: 'Medium', notes: '', daysLate: 0, when: '', ...o });
function project(date) {
  return {
    date, today, matched: true, who: 'Alexander Woung', airtableUrl: 'https://airtable.com/appxqINt5XKw7a76A/tblRBxm2N53331mIm', readAt: '', hidden: 4,
    overdue: [row('recP0000000000001', "Prepare Youssef's slide presentation", day(-13), { daysLate: 13, when: `Overdue 13 d (due ${slash(day(-13))})` })],
    due: [
      row('recP0000000000002', 'Submit Payroll', date, { ids: ['recP0000000000002', 'recP0000000000003'], copies: 2, money: true, agent: 'Ledger', when: date === today ? 'Due today' : `Due ${slash(date)}` }),
      // The same as a to-do item: never shown twice.
      row('recP0000000000009', 'Reply to Pete about Twenty West', date, { when: 'Due today' }),
    ],
    week: [row('recP0000000000004', 'Record the onboarding video', day(3), { when: `Due ${slash(day(3))}`, client: 'Dulcy' })],
    alerts: [row('recP0000000000005', 'Increasing Bounce Rate - [GMG] Beauty', day(-5), { agent: 'Atlas', when: 'Overdue 5 d' })],
  };
}

async function open(device) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [], posts = [], needsAsked = [], projectAsked = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (route.request().method() === 'POST') { posts.push({ p, body: route.request().postData() ?? '' }); return ok({ ok: true }); }
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/needs') {
      const date = u.searchParams.get('date') ?? today; needsAsked.push(date);
      return ok({ day: date === today ? 'today' : 'date', date, items: date === today ? ITEMS : [], counts: { total: date === today ? 2 : 0, now: 1, later: 1 }, errors: [] });
    }
    if (p === '/project-tasks') { const date = u.searchParams.get('date') ?? today; projectAsked.push(date); return ok(project(date)); }
    if (p === '/today') return ok({ brief: null, team: [], decisions: {}, needs: { top: ITEMS, counts: { total: 2, now: 1, later: 1 }, errors: [] }, campaigns: null, week: null, activity: [], reports: [], blockErrors: [], pending: ['campaigns', 'week', 'activity'], asOf: new Date().toISOString() });
    if (p === '/badges') return ok({ decisions: 0, needs: 2, inbox: 0, chat: 0 });
    return ok({});
  });
  await page.addInitScript(() => { class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() {} } window.EventSource = FakeES; });
  return { context, page, errors, posts, needsAsked, projectAsked };
}

for (const [name, device] of [['desktop', null], ['iphone', 'iPhone 13']]) {
  const { context, page, errors, posts, needsAsked, projectAsked } = await open(device);
  await page.goto(`${BASE}/#/needs`);
  await page.getByText('Reply to Pete about Twenty West').first().waitFor({ timeout: 8000 });
  const section = page.locator('[data-testid="project-tasks"]');
  await section.waitFor({ timeout: 5000 });
  await wait(200);
  await shot(page, `todo-${name}`);

  // ---------- Project tasks ----------
  check(await page.getByRole('heading', { name: /^Project tasks/ }).isVisible(), `${name}: "Project tasks" heading is visible`);
  const lastTodo = await page.locator('article').last().boundingBox(), sec = await section.boundingBox();
  check(lastTodo && sec && sec.y >= lastTodo.y + lastTodo.height, `${name}: the section sits below the to-do items`);
  check(projectAsked.includes(today), `${name}: asks /project-tasks for today`);
  for (const t of ['Overdue', 'Due today', 'This week']) check(await section.getByText(t, { exact: true }).first().isVisible(), `${name}: group "${t}"`);
  check(await section.getByText("Prepare Youssef's slide presentation").isVisible() && await section.getByText('Record the onboarding video').isVisible(), `${name}: overdue and this-week tasks listed`);
  check(await section.locator('[data-testid="project-task"]', { hasText: 'Submit Payroll' }).count() === 1 && await section.getByText('×2').isVisible(), `${name}: copies as one row (×2)`);
  check(await page.getByText('Reply to Pete about Twenty West', { exact: true }).count() === 1, `${name}: a PM task that is also a to-do item is shown once`);
  check(await section.getByText(/1 campaign alert the agents handle/).isVisible() && !(await section.getByText('Increasing Bounce Rate - [GMG] Beauty').isVisible()), `${name}: alerts folded into one line`);
  // Done (both copies), Not now → Monday, Not mine.
  await section.getByRole('button', { name: 'Done: Submit Payroll' }).click();
  await wait(250);
  check(posts.filter((x) => /\/my-tasks\/recP000000000000[23]\/done$/.test(x.p)).length === 2, `${name}: Done ticks every copy in Airtable`);
  check(await section.locator('[data-testid="project-task"]', { hasText: 'Submit Payroll' }).count() === 0, `${name}: a done task leaves the section`);
  await section.getByRole('button', { name: 'Not now: Record the onboarding video' }).click();
  await section.getByRole('button', { name: 'Monday' }).click();
  await wait(250);
  check(posts.some((x) => /recP0000000000004\/snooze$/.test(x.p) && /monday/.test(x.body)), `${name}: Not now → Monday moves the due date in Airtable`);
  await section.getByRole('button', { name: "Not mine: Prepare Youssef's slide presentation" }).click();
  await wait(250);
  check(posts.some((x) => /recP0000000000001\/notmine$/.test(x.p)), `${name}: Not mine closes it in Airtable`);
  const doneBtn = section.getByRole('button', { name: /^Done:/ }).first();
  if (await doneBtn.count()) { const b = await doneBtn.boundingBox(); check(b && b.height >= 44 && b.width >= 44, `${name}: buttons are 44 px touch targets`); }

  // ---------- The date picker ----------
  const dateBtn = page.getByRole('button', { name: /pick a date/ });
  check(await dateBtn.isVisible(), `${name}: the date label is a button`);
  await dateBtn.click();
  const dlg = page.getByRole('dialog', { name: 'Pick a date' });
  await dlg.waitFor({ timeout: 3000 });
  await wait(400);
  if (OUT) await page.screenshot({ path: `${OUT}/calendar-${name}.png` });
  const vb = page.viewportSize(), db = await dlg.boundingBox();
  check(db && db.x >= 0 && db.x + db.width <= vb.width + 1 && db.y + db.height <= vb.height + 1, `${name}: the calendar is inside the screen`);
  if (device) {
    const cell = await dlg.locator(`[data-day="${today}"]`).boundingBox();
    check(cell && cell.height >= 44, `${name}: day cells are big enough to tap (${cell?.height}px)`);
    check(db && Math.abs(db.y + db.height - vb.height) <= 2, `${name}: a sheet from the bottom of the screen`);
  }
  check(await dlg.locator(`[data-day="${today}"]`).getAttribute('aria-pressed') === 'true', `${name}: today is selected`);
  await page.keyboard.press('Escape');
  await wait(150);
  check(await dlg.count() === 0, `${name}: Escape closes it`);
  // Jump 10 days back (the month may change: use the arrows when needed).
  const target = day(-10);
  await dateBtn.click(); await dlg.waitFor();
  if (target.slice(0, 7) !== today.slice(0, 7)) await dlg.getByRole('button', { name: 'Previous month' }).click();
  await dlg.locator(`[data-day="${target}"]`).click();
  await page.waitForFunction((d) => location.hash === `#/needs/${d}`, target, { timeout: 5000 });
  await page.getByText('10 days ago').waitFor({ timeout: 5000 });
  await page.locator('[data-testid="project-tasks"]').getByText(`Due ${slash(target)}`, { exact: true }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check(needsAsked.includes(target) && projectAsked.includes(target), `${name}: the picked day loads (to-do and project tasks for ${target})`);
  check(await page.getByRole('button', { name: new RegExp(`${slash(target)}: pick a date`) }).isVisible(), `${name}: the label shows the picked date`);
  check(await page.locator('[data-testid="project-tasks"]').getByText(`Due ${slash(target)}`, { exact: true }).first().isVisible(), `${name}: project tasks for that day ("Due ${slash(target)}")`);
  await shot(page, `todo-10-days-back-${name}`);
  // Too far back is off; "Today" in the calendar goes back.
  await dateBtn.click(); await dlg.waitFor();
  const far = day(-61);
  for (let i = 0; i < 3 && !(await dlg.locator(`[data-day="${far}"]`).count()); i++) {
    const prev = dlg.getByRole('button', { name: 'Previous month' });
    if (await prev.isDisabled()) break;
    await prev.click();
  }
  const farCell = dlg.locator(`[data-day="${far}"]`);
  check(!(await farCell.count()) || await farCell.isDisabled(), `${name}: a day more than 60 days back cannot be picked`);
  await dlg.getByRole('button', { name: 'Today', exact: true }).click();
  await page.waitForFunction(() => location.hash === '#/needs', null, { timeout: 5000 });
  check(true, `${name}: "Today" in the calendar goes back to today`);
  const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(width <= 0, `${name}: no sideways scroll (${width})`);

  // ---------- Today page: the section under Do now ----------
  await page.goto(`${BASE}/#/today`);
  await page.locator('[data-testid="project-tasks"]').waitFor({ timeout: 8000 });
  const doNow = await page.getByRole('heading', { name: 'Do now' }).boundingBox();
  const sec2 = await page.locator('[data-testid="project-tasks"]').boundingBox();
  check(doNow && sec2 && sec2.y > doNow.y, `${name}: Today shows Project tasks under Do now`);
  await shot(page, `today-${name}`);
  check(!errors.length, `${name}: no page errors ${errors.join(' | ')}`);
  await context.close();
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
