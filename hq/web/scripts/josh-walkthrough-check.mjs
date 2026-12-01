// Browser check for Alex's 2026-12-01 walkthrough with Josh: Inbox arrows (one at a time and an opened conversation),
// no "Edit & send" button, CC / BCC on a reply, the "Synced" line, the "New version" bar, Decisions' Inbox line and
// Josh's Today (Atlas's reply brief). The real HQ bundle; every /hq/api call answered here (nothing reaches a server).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   node hq/web/scripts/josh-walkthrough-check.mjs
// Needs Playwright and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5183';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const NOW = new Date().toISOString();
const row = (n) => ({
  id: `recTHREAD0000000${n}`, tab: 'approve', prospect: `Prospect ${n}`, email: `p${n}@acme.com`, company: `Acme ${n}`, client: 'Acme', clientKey: 'acme', wsRec: 'recWS0000000000001',
  intent: 'Interested', at: new Date(Date.now() - n * 3_600_000).toISOString(), theySaid: `Message ${n}`, followup: 0, followupType: '', nextFollowUp: null, bookedAt: '',
  state: 'Needs Approval', pressed: '', error: '', bookingLink: false, gap: false, bookedLine: '', bookedUrl: '', booksAt: '', kind: 'reply', lastSentByUs: false, answeredOutside: false,
  linkDraft: null, campaign: 'Camp', home: '', clientActive: true, category: 'interested', noDraft: false, untracked: false, echoDrafts: true, echoFailed: false,
  priority: 2, priorityLabel: 'Has a question', summary: { said: `They asked ${n}`, next: 'Send Echo\'s reply' }, echoNote: '',
});
const ROWS = [row(1), row(2), row(3)];
const thread = (r) => ({
  row: r, subject: 'Re: idea', campaign: 'Camp', latest: r.theySaid, messages: [], timeline: [{ who: 'them', name: r.prospect, email: r.email, at: r.at, body: r.theySaid, quoted: '', kind: 'reply', step: null, stepFrom: null, latest: true }],
  stepsFromCopy: false, draft: `Hi ${r.prospect}, would Tue 12/2 at 11am PT or Wed 12/3 at 2pm PT work?`, reason: '', question: '', offeredTimes: [], bookingLinks: [], threadUrl: '', decisionId: '',
  canAct: true, canEdit: true, sentAt: '', dueAt: '', notes: [], replier: null, copies: { cc: ['owner@acme.com'], bcc: [], problem: '' },
});
const QUEUE = { client: '', items: ROWS, noDraft: [], sending: 0, byPriority: { 1: 0, 2: 3, 3: 0, 4: 0 }, caughtUp: false, clients: [{ key: 'acme', name: 'Acme', count: 3, active: true }], unsorted: 0, truncated: false, readAt: NOW, lastManualSend: NOW };
const LIST = { tab: 'all', nodraft: false, when: '', client: '', rows: ROWS, total: 3, page: 1, pages: 1, counts: { approve: 3, nodraft: 0, waiting: 0, booked: 0, handed: 0, closed: 0 },
  categories: { meeting: 0, interested: 3, new: 0, followups: 0, won: 0, lost: 0, unsorted: 0 }, noDraftBy: {}, check: { total: 3, sum: 3, ok: true }, unsorted: { total: 0, noClient: 0 },
  clients: [{ key: 'acme', name: 'Acme', count: 3, active: true }], replierClients: [], linkDrafts: 0, notes: [], readAt: NOW, truncated: false, lastManualSend: null };
const TODAY_MEMBER = { brief: { title: 'Atlas: your replies today', body: '**Replies waiting:** 3 (3 with Echo\'s draft ready, 0 waiting for a draft)\n**Follow-ups due:** none today.', created: NOW, dryRun: false, agent: 'Atlas' },
  team: [{ agent: 'Ada', ok: true, line: 'ok' }, { agent: 'Echo', ok: true, line: 'ok' }], decisions: { Orchestrator: 0 }, needs: { top: [{ key: 'inbox', kind: 'inbox', group: 'now', agent: 'Echo', title: '3 replies waiting in the Inbox', why: '', steps: '', action: { label: 'Open Inbox', href: 'inbox' }, link: null, canDone: false, canSnooze: false, at: NOW }], counts: { total: 1, now: 1, later: 0 }, errors: [] },
  campaigns: null, week: null, activity: [], reports: [], blockErrors: [], pending: [], asOf: NOW };

async function open({ role = 'member', device, entry = () => 'assets/index-SAME.js', sent }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname.replace('/hq/api', '');
    const ok = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'joshua@dulcy.io', name: 'Josh', role } });
    if (p === '/version') return ok({ commit: 'abc1234', entry: entry() });
    if (p === '/inbox/queue') return ok(QUEUE);
    if (p === '/inbox') return ok(LIST);
    if (p === '/inbox/live') return ok({ counts: {}, waiting: 0, waitingOldest: null, recent: [], lastRuns: [] });
    const t = /^\/inbox\/(rec\w+)$/.exec(p);
    if (t && route.request().method() === 'GET') return ok(thread(ROWS.find((r) => r.id === t[1]) ?? ROWS[0]));
    if (t && route.request().method() === 'POST') { sent?.push(JSON.parse(route.request().postData() ?? '{}')); return ok({ ok: true, status: 'Approved' }); }
    if (p === '/today') return ok(TODAY_MEMBER);
    if (p === '/decisions') return ok({ piles: { Orchestrator: [], Replies: [] }, order: ['Orchestrator'], inbox: { waiting: 3, followups: 1, oldest: NOW } });
    if (p === '/clients') return ok({ clients: [], summary: {} });
    return ok({});
  });
  await page.addInitScript(() => {
    class FakeES extends EventTarget { constructor(url) { super(); this.url = url; this.readyState = 1; setTimeout(() => this.dispatchEvent(new MessageEvent('ready', { data: '{}' })), 10); } close() { this.readyState = 2; } }
    FakeES.CONNECTING = 0; FakeES.OPEN = 1; FakeES.CLOSED = 2;
    window.EventSource = FakeES;
    try { localStorage.setItem('hq.inbox.mode', 'queue'); } catch { /* */ }
  });
  return { context, page, errors };
}

// 1. One at a time: arrows, keyboard, no "Edit & send", CC / BCC, Synced line (desktop and phone).
for (const device of [undefined, 'iPhone 13']) {
  const sent = [];
  const { context, page, errors } = await open({ device, sent });
  const tag = device ? 'phone' : 'desktop';
  await page.goto(`${BASE}/hq/#/inbox/queue`);
  await wait(2500); if (process.env.DEBUG) { console.log((await page.innerText('body')).slice(0, 1500)); console.log(errors); }
  await page.getByRole('heading', { name: /Prospect 1/ }).waitFor({ timeout: 10_000 });
  check(true, `${tag}: queue opens on the first in line (Prospect 1)`);
  check(await page.getByText('1 of 3', { exact: true }).count() > 0, `${tag}: "1 of 3" position shown`);
  check(await page.getByRole('button', { name: /Edit\s*&\s*send/i }).count() === 0, `${tag}: no "Edit & send" button`);
  check(await page.getByRole('button', { name: 'Open full details' }).count() === 0, `${tag}: no "Open full details" button`);
  const next = page.getByRole('button', { name: 'Next conversation' });
  check(await next.isVisible(), `${tag}: Next arrow visible`);
  const box = await next.boundingBox();
  const vh = page.viewportSize().height;
  check(!!box && box.y + box.height <= vh && box.y >= 0, `${tag}: Next arrow is on screen (sticky bar), y=${box && Math.round(box.y)} of ${vh}`);
  await next.click();
  await page.getByRole('heading', { name: /Prospect 2/ }).waitFor({ timeout: 5_000 });
  check(true, `${tag}: Next moves to Prospect 2 without sending`);
  if (!device) {
    await page.keyboard.press('ArrowRight');
    await page.getByRole('heading', { name: /Prospect 3/ }).waitFor({ timeout: 5_000 });
    check(true, 'desktop: → moves to the next one');
    await page.keyboard.press('k');
    await page.getByRole('heading', { name: /Prospect 2/ }).waitFor({ timeout: 5_000 });
    check(true, 'desktop: K moves back');
  } else {
    await page.getByRole('button', { name: 'Previous conversation' }).click();
    await page.getByRole('heading', { name: /Prospect 1/ }).waitFor({ timeout: 5_000 });
    check(true, 'phone: Previous moves back');
  }
  check(sent.length === 0, `${tag}: moving sent nothing`);
  // CC / BCC on this reply.
  check(await page.getByText('owner@acme.com').count() > 0, `${tag}: the client's default CC shows`);
  await page.getByRole('button', { name: 'Add CC / BCC' }).click();
  await page.getByPlaceholder('name@company.com, other@company.com').first().fill('boss@acme.com');
  await page.getByRole('button', { name: /^Send/ }).first().click();
  await wait(500);
  check(sent.length === 1 && sent[0].cc === 'boss@acme.com' && sent[0].verdict === 'approve', `${tag}: Send carries the CC typed (${JSON.stringify(sent[0] ?? {})})`);
  check(await page.getByTestId('synced').count() > 0, `${tag}: "Synced" line shown`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check(!overflow, `${tag}: no sideways scroll`);
  check(!errors.length, `${tag}: no page errors ${errors.join(' | ')}`);
  await context.close();
}

// 2. All conversations → open one → arrows step through the list in its order.
{
  const { context, page } = await open({ role: 'owner' });
  await page.goto(`${BASE}/hq/#/inbox/all`);
  await page.getByText('Prospect 1').first().waitFor({ timeout: 10_000 });
  await page.getByText('Prospect 1').first().click();
  await page.getByTestId('thread-pos').waitFor({ timeout: 10_000 });
  check((await page.getByTestId('thread-pos').innerText()).startsWith('1 of 3'), 'thread page: "1 of 3" from the list');
  await page.getByRole('button', { name: 'Next conversation' }).click();
  await page.getByRole('heading', { name: /Prospect 2/ }).waitFor({ timeout: 5_000 });
  check(true, 'thread page: Next opens the next conversation of the list');
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('heading', { name: /Prospect 1/ }).waitFor({ timeout: 5_000 });
  check(true, 'thread page: ← goes back');
  await context.close();
}

// 3. New version bar: the server serves another build than the page runs.
{
  let entry = 'assets/index-OLD.js';
  const { context, page } = await open({ entry: () => entry });
  await page.goto(`${BASE}/hq/#/today`);
  await wait(1500);
  check(await page.getByTestId('new-version').count() === 1, 'new version: the bar shows when the served build differs from the running one');
  await context.close();
}

// 4. Josh's Today and Decisions.
{
  const { context, page } = await open({ role: 'member' });
  await page.goto(`${BASE}/hq/#/today`);
  await page.getByText("Atlas's brief: replies").waitFor({ timeout: 10_000 });
  check(true, "Josh's Today: Atlas's reply brief, not Ada's");
  check(await page.getByText("Ada's morning brief").count() === 0, "Josh's Today: no Ada's brief");
  check(await page.getByText('Riley').count() === 0, "Josh's Today: Riley not on his team panel");
  await page.goto(`${BASE}/hq/#/decisions`);
  await page.getByTestId('inbox-line').waitFor({ timeout: 10_000 });
  check((await page.getByTestId('inbox-line').innerText()).includes('4 replies waiting in the Inbox'), 'Decisions: one "replies waiting in the Inbox" line instead of reply cards');
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
