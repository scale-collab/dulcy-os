// Browser check for "Where Alex hears about things" (Alex 2026-11-30): agents message him in chat (unread badges on
// the Chat tab and each agent, the agent's own message marked "Needs you" / "New" with "Open in HQ", a live "chat"
// event refreshing the badges), Josh's desktop alerts for new replies (the "Turn on desktop alerts" button asks the
// browser, saves the switch, and a new reply after an Inbox change makes a desktop notification whose click opens the
// thread; a mock Notification, nothing real), the Notifications settings (the new kinds, the desktop switch) and
// Riley's "watches n8n errors" line. Desktop and iPhone 13. The real HQ bundle, every /hq/api call answered here.
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5183 node hq/web/scripts/agent-messages-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check. SHOTS=<dir> saves screenshots.
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;

const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5183';
const SHOTS = process.env.SHOTS ?? '';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false }); };

const COLE_MSG = '**Nick (ProTech)** sent an SMS in Close.\n\n> Can we start Monday?\n\nDeal: Contract sent · $2,000/month.\n\nMy suggested reply (nothing is sent; reply from Close yourself, or tell me what to change):\n> Monday works. I will send the onboarding form today.';
const row = (id, prospect, at) => ({ id, tab: 'approve', prospect, email: `${prospect.toLowerCase()}@acme.example`, company: 'Acme', client: 'Acme Co', clientKey: 'acme', wsRec: '', intent: 'Interested', at, theySaid: 'Sounds good, what does it cost?', followup: 0, followupType: '', nextFollowUp: null, bookedAt: '', state: 'Needs Approval', pressed: '', error: '', bookingLink: false, gap: false, bookedLine: '', bookedUrl: '', booksAt: '', kind: 'reply', lastSentByUs: false, linkDraft: null, campaign: 'Q4', home: '', clientActive: true, priority: 2, priorityLabel: 'Interested', summary: { said: 'Asks about the price', next: 'Send the price' }, echoNote: '', category: 'interested', noDraft: false, untracked: false, echoDrafts: true, echoFailed: false });
const inbox = (rows) => ({ tab: 'all', nodraft: false, when: 'today', client: '', rows, total: rows.length, page: 1, pages: 1, counts: { needs: 0, approve: rows.length, nodraft: 0, waiting: 0, booked: 0, handed: 0, closed: 0 }, categories: { meeting: 0, interested: rows.length, new: 0, followups: 0, won: 0, lost: 0 }, noDraftBy: { meeting: 0, interested: 0, new: 0, followups: 0, won: 0, lost: 0 }, check: { total: rows.length, sum: rows.length, ok: true, statusSum: rows.length, clientsSum: rows.length, clientsTotal: rows.length }, unsorted: { total: 0, noClient: 0 }, truncated: false, clients: [], notes: [], readAt: '2026-11-30T17:00:00Z', replierClients: [], linkDrafts: 0 });

async function open({ device, role = 'owner', hash = '#/chat/Cole/5', desktopReplies = role !== 'owner', perm = 'default' }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const seen = { put: [], unreadReads: 0, inboxReads: 0, desktopReads: 0 };
  const st = { unread: { total: 3, byAgent: { Cole: 2, Riley: 1 } }, rows: [row('recINBOXOLD000001', 'Sam', '2026-11-30T15:00:00Z')], desktop: desktopReplies, items: [{ id: 7, type: 'reply', title: 'Reply to Sam', body: 'Acme Co', url: '#/thread/recINBOXOLD000001', at: '2026-11-30T15:00:00Z' }] };
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/hq/api', '');
    const ok = (body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: role === 'owner' ? 'alex@dulcy.io' : 'josh@dulcy.io', name: role === 'owner' ? 'Alex' : 'Josh', role } });
    if (p === '/chat/unread') { seen.unreadReads++; return ok(st.unread); }
    if (p === '/chat/latest') return ok({ agent: 'Cole', threadId: 5 });
    if (p === '/chat/suggestions') return ok({ agent: 'Cole', date: '2026-11-30', questions: [] });
    if (p === '/chat/threads') return ok({ threads: [{ id: 5, agent: 'Cole', askedBy: 'user', parentId: null, title: 'Nick: sent an SMS', updated: '2026-11-30T16:31:00Z', opened: null, archived: false, mine: true, messages: 1, unread: 1 }, { id: 4, agent: 'Cole', askedBy: 'user', parentId: null, title: 'Messages from Cole', updated: '2026-11-30T12:00:00Z', opened: null, archived: false, mine: true, messages: 1, unread: 1, inbox: true }] });
    if (p === '/chat/files/limits') return ok({ maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: ['png', 'pdf'] });
    if (p === '/chat/threads/5') {
      st.unread = { total: 2, byAgent: { Cole: 1, Riley: 1 } };
      return ok({ thread: { id: 5, agent: 'Cole', askedBy: 'user', parentId: null, title: 'Nick: sent an SMS', archived: false, mine: true, children: [], messages: [
        { id: 51, role: 'assistant', author: 'Cole', text: COLE_MSG, sources: [], tools: [], created: '2026-11-30T16:31:00Z', files: [], proactive: true, kind: 'needs_you', link: 'sales', unread: true },
      ] } });
    }
    if (p === '/push/settings' && req.method() === 'PUT') { const b = JSON.parse(req.postData() ?? '{}'); seen.put.push(b); if (typeof b.desktopReplies === 'boolean') st.desktop = b.desktopReplies; return ok({ ok: true, settings: {}, desktopReplies: st.desktop }); }
    if (p === '/push/settings') {
      const owner = role === 'owner';
      return ok({ settings: owner ? { decision: true, agent: true, client: true, error: true, urgent: true, deploy: true, good: true, step: true, reply: false } : { decision: false, agent: false, client: false, error: false, urgent: false, deploy: false, good: false, step: false, reply: true },
        desktopReplies: st.desktop, devices: [], limits: { perMinute: 1, perDay: 60, groupMinutes: 3, agentMinutes: 10 }, role });
    }
    if (p === '/push/key') return ok({ publicKey: 'BAAA' });
    if (p === '/urgent') return ok({ state: { on: false, reason: 'Urgent calls are off on the server.', missing: [] }, settings: { on: true, quietStart: '22:00', quietEnd: '07:00', types: {} }, quietNow: false, types: [], limits: { perHour: 3, perDay: 10, audioMinutes: 15 }, calls: [] });
    if (p === '/inbox') { seen.inboxReads++; return ok(inbox(st.rows)); }
    // Desktop alerts (2026-11-30): the server's queue for this person (every kind switched on), not the Inbox list.
    if (p === '/push/desktop') { seen.desktopReads++; const after = JSON.parse(req.postData() ?? '{}').after; const lastId = Math.max(0, ...st.items.map((i) => i.id)); return ok({ on: st.desktop, lastId, items: after === null || after === undefined ? [] : st.items.filter((i) => i.id > after) }); }
    if (/^\/inbox\/rec/.test(p)) return ok({ error: 'not in this check' }, 404);
    if (p === '/inbox/queue') return ok({ client: '', items: [], noDraft: [], sending: 0, byPriority: { 1: 0, 2: 0, 3: 0, 4: 0 }, caughtUp: true, clients: [], unsorted: 0, truncated: false, readAt: '2026-11-30T17:00:00Z' });
    if (p === '/inbox/live') return ok({ since: '2026-11-30T05:00:00Z', waiting: 0, waitingOldest: null, readAt: '2026-11-30T17:00:00Z', counts: { drafted: 0, needInput: 0, noReply: 0, leftToClient: 0, other: 0, dryRun: 0, redone: 0 }, recent: [], lastRuns: [] });
    if (p === '/agents/Riley') return ok({ agent: { name: 'Riley', role: 'Automation and fixes', does: 'Fixes systems', reportsTo: 'Ada', manages: [] }, status: { agent: 'Riley', ok: true, line: 'All good' }, lastOk: '2026-11-30T16:45:00Z', lastFail: null, runs: [], decisions: [], activity: [], tasks: [], reports: [], rileyWatch: { on: true, reason: '', lastCheck: '2026-11-30T16:50:00Z', newToday: 2, runsToday: 5, stale: false, staleMinutes: null } });
    if (p === '/badges') return ok({ decisions: 0, needs: 0, inbox: 1, chat: st.unread.total });
    return ok({});
  });
  await page.addInitScript(({ perm }) => {
    // A controllable live stream: window.__emit('chat') sends a "change" event like the server does.
    class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; (window.__es ??= []).push(this); setTimeout(() => this.dispatchEvent(new Event('ready')), 30); } close() { this.readyState = 2; } }
    window.EventSource = FakeES;
    window.__emit = (topic) => { for (const s of window.__es ?? []) s.dispatchEvent(new MessageEvent('change', { data: JSON.stringify({ topic }) })); };
    // A mock Notification: records the permission prompt and each notification (nothing real is shown).
    window.__notes = []; window.__asked = 0;
    class FakeNotification { constructor(title, opts) { this.title = title; this.opts = opts; this.onclick = null; window.__notes.push(this); } close() { this.closed = true; } }
    FakeNotification.permission = perm;
    FakeNotification.requestPermission = async () => { window.__asked++; FakeNotification.permission = 'granted'; return 'granted'; };
    window.Notification = FakeNotification;
  }, { perm });
  await page.goto(`${BASE}/hq/${hash}`);
  return { context, page, errors, seen, st };
}
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  // 1. Chat: the agent's own message, marked; unread badges on the Chat tab and the agent; a live "chat" event re-reads them.
  {
    const { context, page, errors, seen, st } = await open({ device });
    const bubble = page.locator('[data-proactive="true"]').first();
    await bubble.waitFor({ timeout: 8000 });
    check(await bubble.isVisible(), `${label}: Cole's own message shows in the chat`);
    check(await page.getByText('Needs you', { exact: true }).first().isVisible(), `${label}: marked "Needs you"`);
    check(await page.getByTestId('unread-mark').first().isVisible(), `${label}: marked "New" (unread when opened)`);
    check(await page.getByRole('button', { name: /Open in HQ/ }).isVisible(), `${label}: "Open in HQ" link`);
    check(await page.getByText(/Monday works\. I will send the onboarding form today\./).isVisible(), `${label}: the suggested draft is in the message`);
    await wait(900);
    const tabBadge = device
      ? page.locator('nav[aria-label="Main"] [aria-label$="unread from your agents"]')
      : page.locator('aside nav[aria-label="Main"] button', { hasText: 'Chat' });
    check(await tabBadge.first().isVisible(), `${label}: the Chat tab has a badge`);
    if (!device) {
      check(/2/.test(await tabBadge.first().innerText()), `desktop: the Chat tab counts 2 unread after opening one`);
      check(await page.locator('nav[aria-label="Agents"] [aria-label="1 unread from Riley"]').first().isVisible(), 'desktop: Riley has an unread badge in the agent rail');
      check(await page.locator('[aria-label="1 unread"]').first().isVisible(), 'desktop: the chat list shows the unread count');
    } else {
      check(await page.getByLabel('Unread messages from other agents').isVisible(), 'phone: a dot on the agent picker for other agents');
      await page.getByRole('button', { name: /Switch agent/ }).click();
      check(await page.locator('[role="listbox"] [aria-label="1 unread from Riley"]').isVisible(), 'phone: Riley has an unread badge in the picker');
      await page.keyboard.press('Escape');
    }
    const before = seen.unreadReads;
    st.unread = { total: 5, byAgent: { Cole: 2, Riley: 3 } };
    await page.evaluate(() => window.__emit('chat'));
    await wait(1400);
    check(seen.unreadReads > before, `${label}: a "chat" live event re-reads the unread counts`);
    if (!device) check(/5/.test(await tabBadge.first().innerText()), 'desktop: the Chat tab now counts 5');
    await shot(page, `agent-msg-chat-${label}`);
    check(await wide(page) <= 0, `${label}: no sideways scroll in chat`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2. Desktop alerts for new replies (Josh): the button asks the browser, saves the switch, a new reply → a notification.
  {
    const { context, page, errors, seen, st } = await open({ device, role: 'member', hash: '#/inbox/all', desktopReplies: true, perm: 'default' });
    await page.getByRole('heading', { name: 'Inbox' }).first().waitFor({ timeout: 8000 });
    await wait(800);
    const banner = page.getByTestId('desktop-alerts-banner');
    if (device) {
      check(!(await banner.isVisible().catch(() => false)), 'phone: no desktop alerts button (phones get push notifications)');
    } else {
      check(await banner.isVisible(), `desktop: the Inbox shows "Allow desktop alerts on this computer" ${errors.join(' | ')}`);
      if (!(await banner.isVisible())) { await context.close(); continue; }
      await page.getByRole('button', { name: 'Turn on desktop alerts' }).click();
      await wait(400);
      check(await page.evaluate(() => window.__asked) === 1, 'desktop: the click asked the browser for permission (once)');
      check(seen.put.some((b) => b.desktopReplies === true), 'desktop: the switch was saved for this person');
      check(!(await banner.isVisible().catch(() => false)), 'desktop: the button goes away once on');
      await wait(1800); // the first read only records what is there
      check(seen.desktopReads >= 1, 'desktop: the alert queue was read to record what is there');
      check(await page.evaluate(() => window.__notes.length) === 0, 'desktop: nothing that was already there is shown');
      // A new reply AND a decision (Alex: "It shouldn't just be inbox replies. It should be all.").
      st.items = [...st.items, { id: 8, type: 'reply', title: 'New reply: Maria at Acme', body: 'Acme Co · Sounds interesting', url: '#/thread/recINBOXNEW000002', at: '2026-11-30T17:05:00Z' }, { id: 9, type: 'decision', title: 'Approve copy + list: Acme roofers', body: 'Scribe', url: '#/decisions/Campaigns', at: '2026-11-30T17:05:10Z' }];
      await page.evaluate(() => window.__emit('inbox'));
      await wait(2200);
      const notes = await page.evaluate(() => window.__notes.map((n) => ({ title: n.title, body: n.opts?.body ?? '', tag: n.opts?.tag ?? '' })));
      check(notes.length === 2 && /^New reply: Maria at Acme$/.test(notes[0].title), `desktop: a notification for the new reply (${JSON.stringify(notes)})`);
      check(notes.length === 2 && /^Approve copy \+ list/.test(notes[1].title), 'desktop: and one for the decision (every kind switched on, not only replies)');
      await page.evaluate(() => window.__notes[0].onclick?.());
      await wait(300);
      check(await page.evaluate(() => window.location.hash) === '#/thread/recINBOXNEW000002', 'desktop: a click opens that thread');
      await page.evaluate(() => window.__emit('inbox'));
      await wait(2200);
      check(await page.evaluate(() => window.__notes.length) === 2, 'desktop: the same item is never shown twice');
    }
    await shot(page, `agent-msg-inbox-${label}`);
    check(await wide(page) <= 0, `${label}: no sideways scroll in the Inbox`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 3. Notifications: the kinds per person, the desktop switch; Riley's watch line.
  {
    const { context, page, errors } = await open({ device, hash: '#/notifications' });
    await page.getByText('What pings you').waitFor({ timeout: 8000 });
    for (const k of ['Approvals', 'Agent questions and updates', 'Client and prospect messages', 'System errors', 'Deploy needed', 'New replies']) check(await page.getByRole('switch', { name: k, exact: true }).isVisible(), `${label}: a switch for "${k}"`);
    check(await page.getByRole('switch', { name: 'New replies', exact: true }).getAttribute('aria-checked') === 'false', `${label}: "New replies" off by default for Alex`);
    check(await page.getByRole('switch', { name: 'Client and prospect messages', exact: true }).getAttribute('aria-checked') === 'true', `${label}: client messages on for Alex`);
    check(await page.getByText('Show my pings on my computer').first().isVisible(), `${label}: the desktop alerts card`);
    check(await page.getByText(/at most one ping per agent every 10 minutes/).isVisible(), `${label}: the agent message rule is explained`);
    check(await wide(page) <= 0, `${label}: no sideways scroll on Notifications`);
    await shot(page, `agent-msg-settings-${label}`);
    await page.goto(`${BASE}/hq/#/agents/Riley`);
    const line = page.getByTestId('riley-watch');
    await line.waitFor({ timeout: 8000 });
    check(/Riley watches n8n errors: last check .+, 2 new today \(5 failed runs\)/.test(await line.innerText()), `${label}: Riley's watch line (${await line.innerText()})`);
    check(await wide(page) <= 0, `${label}: no sideways scroll on Riley's page`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
