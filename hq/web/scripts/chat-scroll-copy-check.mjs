// Browser check, iPhone 13 (Alex 2026-12-01 on the phone: a chat opened at the TOP; he could not copy messages):
// the chat opens at the newest message, stays at the bottom on a new message, does not jump when scrolled up and shows
// "↓ New messages", and Copy (long-press sheet) puts the plain text on the clipboard, for an agent's message and your own.
// 2026-12-01: a long-press shows only HQ's sheet (no iOS page highlight); "Select text" makes only that message selectable
// until a tap elsewhere. The HQ API is mocked.
//   (cd hq/web && npm run build && npx vite preview --port 5184 --strictPort) &
//   HQ_PREVIEW_URL=http://localhost:5184 node hq/web/scripts/chat-scroll-copy-check.mjs
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const ORIGIN = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5184';
const BASE = `${ORIGIN}/hq/`;
const now = Date.now();
const msg = (id, role, text, ago) => ({ id, role, author: role === 'user' ? 'Owner' : 'Ada', text, sources: role === 'user' ? [] : ['Campaigns'], tools: [], created: new Date(now - ago * 60000).toISOString(), reactions: [] });
let messages = [];
for (let i = 1; i <= 30; i++) messages.push(i % 2 ? msg(i, 'user', `Question number ${i}: how are the campaigns doing this week?`, 300 - i) : msg(i, 'assistant', `**Answer ${i}.** Campaign 607 sent 1,240 emails, 14 replies, 3 interested.\n\n- Bounce 1.2%\n- Next step: top up the list.\n\nSources: Campaigns`, 300 - i));
messages[messages.length - 1].text = 'LAST AGENT MESSAGE: the final answer is 42.';
let replyDelay = 0;
const thread = () => ({ id: 7, agent: 'Ada', askedBy: 'user', parentId: null, title: 'Campaigns this week', mine: true, messages, children: [] });

await (async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', ''); const m = route.request().method();
    const j = (b, s = 200) => route.fulfill({ status: s, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/me') return j({ user: { email: 'o@x.io', name: 'Owner', role: 'owner' } });
    if (p === '/events') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
    if (p === '/chat/latest') return j({ threadId: 7 });
    if (p === '/chat/threads') return j({ threads: [{ id: 7, agent: 'Ada', title: 'Campaigns this week', askedBy: 'user', mine: true, updated: new Date().toISOString(), messages: messages.length }] });
    if (p === '/chat/threads/7') return j({ thread: thread() });
    if (p === '/chat/suggestions') return j({ agent: 'Ada', date: '2026-12-01', questions: [] });
    if (p === '/chat/unread') return j({ total: 0, agents: {}, threads: {} });
    if (p === '/chat' && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      await new Promise((r) => setTimeout(r, replyDelay));
      const n = messages.length;
      messages = [...messages, msg(n + 1, 'user', body.message, 0), msg(n + 2, 'assistant', `NEW REPLY to "${body.message}": done.\n\nLine two of the reply.\n\nLine three.`, 0)];
      return j({ threadId: 7, agent: 'Ada' });
    }
    if (p === '/badges') return j({ decisions: 0, needs: 0, inbox: 0 });
    return j({});
  });

  const gap = () => page.evaluate(() => { const el = document.scrollingElement; return Math.round(el.scrollHeight - (window.scrollY + window.innerHeight)); });
  const lastVisibleAboveComposer = async (needle) => page.evaluate((needle) => {
    const all = [...document.querySelectorAll('[data-copy-text]')]; const last = all.filter((e) => e.textContent.includes(needle)).at(-1);
    const form = document.querySelector('[data-testid="chat-composer"]');
    if (!last || !form) return { ok: false, why: 'missing' };
    const b = last.getBoundingClientRect(); const f = form.querySelector('.rounded-2xl').getBoundingClientRect();
    return { ok: b.bottom <= f.top + 1 && b.top >= 0, msgBottom: Math.round(b.bottom), composerTop: Math.round(f.top), vh: window.innerHeight };
  }, needle);
  const results = [];
  const check = (name, ok, info) => { results.push({ name, ok: !!ok, info }); };

  // 1. Open the thread: at the bottom, last message visible above the composer.
  await page.goto(`${BASE}#/chat/Ada/7`);
  await page.waitForSelector('text=LAST AGENT MESSAGE');
  await page.waitForTimeout(600);
  check('opens at the bottom (gap to page end <= 4px)', (await gap()) <= 4, { gap: await gap() });
  const v1 = await lastVisibleAboveComposer('LAST AGENT MESSAGE');
  check('newest message visible, not under the composer', v1.ok, v1);

  // 2. Send a message: stays at the bottom with the new reply visible.
  replyDelay = 300;
  await page.fill('textarea[aria-label="Message Ada"]', 'ping one');
  await page.click('button[aria-label="Send"]');
  await page.waitForSelector('text=NEW REPLY to "ping one"');
  await page.waitForTimeout(600);
  check('after a new message: still at the bottom', (await gap()) <= 4, { gap: await gap() });
  const v2 = await lastVisibleAboveComposer('NEW REPLY to "ping one"');
  check('new reply visible above the composer', v2.ok, v2);

  // 3. Scrolled up while the reply comes in: no jump, "New messages" shows; tapping it goes back down.
  replyDelay = 1500;
  await page.fill('textarea[aria-label="Message Ada"]', 'ping two');
  await page.click('button[aria-label="Send"]');
  await page.waitForTimeout(300);
  await page.evaluate(() => window.scrollTo(0, 200));
  await page.waitForTimeout(150);
  const yBefore = await page.evaluate(() => window.scrollY);
  await page.waitForSelector('text=NEW REPLY to "ping two"');
  await page.waitForTimeout(500);
  const yAfter = await page.evaluate(() => window.scrollY);
  check('scrolled up: the page did not jump on a new message', Math.abs(yAfter - yBefore) < 5, { yBefore, yAfter });
  const btn = await page.$('[data-testid="new-messages"]');
  check('"New messages" button shows', !!btn && (await btn.isVisible()), {});
  if (btn) { await btn.tap(); await page.waitForTimeout(1200); }
  check('tap "New messages": back at the bottom', (await gap()) <= 4, { gap: await gap() });
  check('button hidden again', !(await page.$('[data-testid="new-messages"]')), {});

  // 4. iPhone (2026-12-01): a bubble is NOT selectable on a touch screen until "Select text" (no iOS highlight / callout).
  const sel = await page.evaluate(() => {
    const el = [...document.querySelectorAll('[data-copy-text]')].at(-1); const cs = getComputedStyle(el); const box = getComputedStyle(el.closest('[data-msg-box]'));
    return { text: cs.userSelect || cs.webkitUserSelect, callout: box.webkitTouchCallout ?? '' };
  });
  check('touch: bubble text not selectable by default, no callout', sel.text === 'none' && (sel.callout === '' || sel.callout === 'none'), sel);

  // 5. Long-press an agent message (touch, CDP) → sheet → Copy → clipboard has the plain text; "Copied" shows.
  const cdp = await ctx.newCDPSession(page);
  const target = page.locator('[data-copy-text]', { hasText: 'NEW REPLY to "ping two"' }).last();
  await target.scrollIntoViewIfNeeded();
  const bb = await target.boundingBox();
  const x = bb.x + 20, y = bb.y + bb.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(650);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const sheet = await page.waitForSelector('[data-testid="msg-sheet"]', { timeout: 3000 }).catch(() => null);
  check('long-press opens the actions sheet', !!sheet, {});
  check('long-press: no page highlight (nothing selected)', await page.evaluate(() => { const s = window.getSelection(); return !s || s.isCollapsed || !String(s).trim(); }), { selected: await page.evaluate(() => String(window.getSelection() ?? '').slice(0, 80)) });
  if (sheet) {
    await page.tap('[data-testid="sheet-copy"]');
    const copiedShown = await page.waitForSelector('[data-testid="sheet-copy"]:has-text("Copied")', { timeout: 1000 }).then(() => true).catch(() => false);
    check('sheet shows "Copied"', copiedShown, {});
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    check('clipboard has the agent message plain text', clip.startsWith('NEW REPLY to "ping two": done.') && clip.includes('Line three.') && !clip.includes('**'), { clip });
    await page.waitForTimeout(900);
  }
  // 6. Your own message too.
  const mine = page.locator('[data-copy-text]', { hasText: /^ping two$/ }).last();
  const mb = await mine.boundingBox();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: mb.x + 10, y: mb.y + mb.height / 2 }] });
  await page.waitForTimeout(650);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  if (await page.waitForSelector('[data-testid="sheet-copy"]', { timeout: 3000 }).catch(() => null)) {
    await page.tap('[data-testid="sheet-copy"]');
    await page.waitForTimeout(200);
    const clip2 = await page.evaluate(() => navigator.clipboard.readText());
    check('clipboard has your own message', clip2 === 'ping two', { clip2 });
  } else check('long-press on your own message opens the sheet', false, {});
  // 7. "Select text": only that message becomes selectable (and selected); a tap elsewhere ends it.
  await page.waitForTimeout(900);
  const t3 = page.locator('[data-copy-text]', { hasText: 'NEW REPLY to "ping two"' }).last();
  const b3 = await t3.boundingBox();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: b3.x + 20, y: b3.y + b3.height / 2 }] });
  await page.waitForTimeout(650);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  if (await page.waitForSelector('[data-testid="msg-sheet"]', { timeout: 3000 }).catch(() => null)) {
    await page.tap('[data-testid="msg-sheet"] button:has-text("Select text")');
    await page.waitForTimeout(300);
    const s7 = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('[data-msg-box]')];
      const on = boxes.filter((b) => b.hasAttribute('data-selecting'));
      const el = on[0]?.querySelector('[data-copy-text]');
      const other = boxes.find((b) => !b.hasAttribute('data-selecting'))?.querySelector('[data-copy-text]');
      return { on: on.length, text: el ? getComputedStyle(el).userSelect : '', other: other ? getComputedStyle(other).userSelect : '', selected: String(window.getSelection() ?? '').slice(0, 40) };
    });
    check('"Select text": only that message selectable, its text selected', s7.on === 1 && s7.text === 'text' && s7.other === 'none' && s7.selected.startsWith('NEW REPLY'), s7);
    await page.tap('textarea[aria-label="Message Ada"]');
    await page.waitForTimeout(200);
    check('a tap elsewhere ends "Select text"', await page.evaluate(() => !document.querySelector('[data-msg-box][data-selecting]')), {});
  } else check('long-press opens the sheet again', false, {});
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/chat-iphone13.png` });

  check('no page errors', errors.length === 0, { errors });
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `  ${JSON.stringify(r.info)}`}`);
  await browser.close();
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
