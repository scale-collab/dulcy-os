// Browser check for reactions and reply threads in HQ chat (Alex 2026-11-30: "react to chats with emojis and reply in
// threads ... yes, no, maybe so"; then "like ChatGPT"). Desktop: on hover a smiley and a reply arrow BESIDE the message,
// vertically centered (right of an agent's message, left of your own), the smiley opens the emoji row, a quick reaction,
// taking yours back, + for more (🤔), no "Update" label on an agent-started message. 2026-11-30 ("they disappear when the
// mouse moves toward them, and sit slightly too high"): the mouse moves step by step from the middle of the message to the
// smiley and clicks it (the buttons never vanish on the way, even through the gap or after a short pause off the
// message), and the buttons are centered on the bubble itself (not on the author line + bubble),
// "N replies" opening the thread panel beside the chat, a reply sent in the thread with replyTo, Escape closing it.
// iPhone 13: a long-press opens the bar (inside the screen), Reply opens the bottom sheet, a reply is sent there.
// The real HQ bundle; every /hq/api call is answered here (nothing real).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5183 node hq/web/scripts/chat-reactions-check.mjs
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
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

const T = '2026-11-30T16:00:00Z';
const msg = (id, role, text, extra = {}) => ({ id, role, author: role === 'user' ? 'Alex' : 'Atlas', text, sources: role === 'user' ? [] : ['Airtable Campaigns'], tools: [], created: T, files: [], ...extra });

async function open({ device }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const st = {
    reacts: [], asks: [],
    reactions: { 51: [{ emoji: '👍', count: 1, mine: true, by: ['Alex'] }], 53: [] },
    replies: [msg(60, 'user', 'Is the first one GMG?', { replyTo: 51 }), msg(61, 'assistant', 'Yes: GMG Q4 is at 72%.', { replyTo: 51 })],
  };
  const top = () => [
    msg(50, 'user', 'Which campaigns are past 60%?'),
    msg(51, 'assistant', '3 campaigns are past 60%:\n- GMG Q4: 72%\n- Acme Ops: 66%\n- Lumen: 61%\n\nShall I plan the next one for GMG?', { reactions: st.reactions[51], replies: st.replies.length, lastReply: T }),
    msg(52, 'user', 'Any bounce rates over 2.5%?'),
    msg(53, 'assistant', 'One: Lumen at 2.9% (watch).', { reactions: st.reactions[53] }),
    msg(54, 'assistant', 'Heads-up: GMG replied on the Beauty campaign.', { proactive: true, kind: 'update' }),
  ].map((m) => (m.reactions && !m.reactions.length ? { ...m, reactions: undefined } : m));
  const toggle = (id, emoji) => {
    const list = (st.reactions[id] ??= []);
    const r = list.find((x) => x.emoji === emoji);
    if (r) st.reactions[id] = list.filter((x) => x !== r); else list.push({ emoji, count: 1, mine: true, by: ['Alex'] });
    return { on: !r, reactions: st.reactions[id] };
  };
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/hq/api', '');
    const ok = (body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/chat/unread') return ok({ total: 0, byAgent: {} });
    if (p === '/chat/latest') return ok({ agent: 'Atlas', threadId: 5 });
    if (p === '/chat/suggestions') return ok({ agent: 'Atlas', date: '2026-11-30', questions: [] });
    if (p === '/chat/threads') return ok({ threads: [{ id: 5, agent: 'Atlas', askedBy: 'user', parentId: null, title: 'Which campaigns are past 60%?', updated: T, opened: T, archived: false, mine: true, messages: 4 + st.replies.length, unread: 0 }] });
    if (p === '/chat/files/limits') return ok({ maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: ['png', 'pdf'] });
    if (p === '/chat/threads/5') return ok({ thread: { id: 5, agent: 'Atlas', askedBy: 'user', parentId: null, title: 'Which campaigns are past 60%?', archived: false, mine: true, children: [], messages: top() } });
    let m = /^\/chat\/messages\/(\d+)\/react$/.exec(p);
    if (m && req.method() === 'POST') { const b = JSON.parse(req.postData() ?? '{}'); st.reacts.push({ id: Number(m[1]), emoji: b.emoji }); return ok(toggle(Number(m[1]), b.emoji)); }
    m = /^\/chat\/messages\/(\d+)\/replies$/.exec(p);
    if (m) return ok({ threadId: 5, agent: 'Atlas', mine: true, readOnly: false, parent: top().find((x) => x.id === Number(m[1])), replies: Number(m[1]) === 51 ? st.replies : [] });
    if (p === '/chat' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() ?? '{}'); st.asks.push(b);
      await wait(250);
      const n = 70 + st.replies.length;
      st.replies.push(msg(n, 'user', b.message, { replyTo: 51 }), msg(n + 1, 'assistant', 'Acme Ops is next at 66%.', { replyTo: 51 }));
      return ok({ threadId: 5, agent: 'Atlas', replyTo: 51, question: st.replies.at(-2), reply: st.replies.at(-1), notes: [] });
    }
    if (p === '/voice/status') return ok({ on: false, reason: 'off', dictate: { on: false, reason: 'off' } });
    if (p === '/badges') return ok({ decisions: 0, needs: 0, inbox: 0, chat: 0 });
    return ok({});
  });
  await page.addInitScript(() => {
    class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; setTimeout(() => this.dispatchEvent(new Event('ready')), 30); } close() { this.readyState = 2; } }
    window.EventSource = FakeES;
  });
  await page.goto(`${BASE}/hq/#/chat/Atlas/5`);
  await page.getByText('3 campaigns are past 60%').waitFor({ timeout: 10_000 });
  return { context, page, errors, st };
}

// ---------- desktop ----------
{
  const { context, page, errors, st } = await open({});
  const answer = page.locator('.group\\/msg', { hasText: 'One: Lumen at 2.9%' });
  const bar = answer.locator('[data-testid="msg-actions"]');
  check(Number(await bar.evaluate((el) => getComputedStyle(el).opacity)) < 0.1, 'desktop: the buttons are hidden until hover');
  await answer.hover();
  await wait(250);
  check(Number(await bar.evaluate((el) => getComputedStyle(el).opacity)) > 0.9, 'desktop: hovering a message shows the buttons');
  check(await bar.getByRole('button', { name: 'Add a reaction' }).isVisible() && await bar.getByRole('button', { name: 'Reply in thread' }).isVisible(), 'desktop: a smiley and a reply arrow');
  check((await bar.getByRole('button', { name: /^React / }).count()) === 0, 'desktop: no emoji bar until the smiley is clicked');
  // Beside the message (to its right), vertically centered ON THE BUBBLE (2026-11-30: they sat too high), not over its top line.
  const bubble = answer.locator('[data-testid="msg-bubble"] > div').first();
  const bubbleBox = await bubble.boundingBox(), barBox = await bar.boundingBox();
  const smiley = bar.getByRole('button', { name: 'Add a reaction' });
  const smileyBox = await smiley.boundingBox();
  check(bubbleBox && barBox && barBox.x >= bubbleBox.x + bubbleBox.width - 1, `desktop: the buttons sit to the right of the message (${barBox?.x} vs ${bubbleBox && bubbleBox.x + bubbleBox.width})`);
  const centerOff = bubbleBox && smileyBox ? Math.abs((smileyBox.y + smileyBox.height / 2) - (bubbleBox.y + bubbleBox.height / 2)) : 99;
  check(centerOff <= 2, `desktop: the smiley is vertically centered on the bubble (${centerOff.toFixed(1)} px off)`);
  check(bubbleBox && barBox && barBox.y > bubbleBox.y, 'desktop: not a bar on top of the message');
  // The toolbar touches the bubble: no gap where the pointer leaves the hover area (the padding is the bridge).
  check(bubbleBox && barBox && barBox.x - (bubbleBox.x + bubbleBox.width) <= 1, `desktop: no gap between the message and its buttons (${barBox && bubbleBox ? (barBox.x - bubbleBox.x - bubbleBox.width).toFixed(1) : '?'} px)`);
  await shot(page, 'desktop-hover');
  // Move the mouse like a person: from the middle of the bubble to the smiley, in small steps; it never vanishes.
  await page.mouse.move(bubbleBox.x + bubbleBox.width / 2, bubbleBox.y + bubbleBox.height / 2);
  await wait(200);
  let vanished = 0;
  const tx = smileyBox.x + smileyBox.width / 2, ty = smileyBox.y + smileyBox.height / 2;
  const sx = bubbleBox.x + bubbleBox.width / 2, sy = bubbleBox.y + bubbleBox.height / 2;
  for (let i = 1; i <= 25; i++) {
    await page.mouse.move(sx + ((tx - sx) * i) / 25, sy + ((ty - sy) * i) / 25);
    await wait(15);
    if (Number(await bar.evaluate((el) => getComputedStyle(el).opacity)) < 0.9) vanished++;
  }
  check(vanished === 0, `desktop: moving from the message to the smiley, the buttons stay (${vanished} of 25 steps hidden)`);
  // A crooked path: briefly off the message (above it, between messages), then onto the button: still there.
  await page.mouse.move(bubbleBox.x + bubbleBox.width - 4, bubbleBox.y - 14);
  await wait(120);
  check(Number(await bar.evaluate((el) => getComputedStyle(el).opacity)) > 0.9, 'desktop: a short slip off the message does not hide them (small delay)');
  await page.mouse.move(tx, ty, { steps: 5 });
  await page.mouse.down(); await page.mouse.up();
  const rowAfterMove = bar.locator('[data-testid="reaction-row"]');
  check(await rowAfterMove.isVisible(), 'desktop: clicking the smiley reached by the mouse opens the emoji row');
  await page.keyboard.press('Escape'); await wait(100);
  // Away from the message: the buttons go (after the short delay).
  await page.evaluate(() => document.activeElement?.blur()); // keyboard focus keeps them on purpose
  await page.mouse.move(5, 5); await wait(600);
  check(Number(await bar.evaluate((el) => getComputedStyle(el).opacity)) < 0.1, 'desktop: away from the message the buttons hide again');
  await page.mouse.move(sx, sy); await wait(150);
  await smiley.click();
  const rowEl = bar.locator('[data-testid="reaction-row"]');
  check(await rowEl.isVisible() && (await rowEl.getByRole('button', { name: /^React / }).count()) === 6, 'desktop: the smiley opens ❤️ 👍 👎 ‼️ 😂 ✅');
  check(await rowEl.getByRole('button', { name: 'More reactions' }).isVisible(), 'desktop: + for more');
  await shot(page, 'desktop-row');
  await rowEl.getByRole('button', { name: 'React No' }).click();
  await wait(200);
  check(st.reacts.at(-1)?.id === 53 && st.reacts.at(-1)?.emoji === '👎', 'desktop: 👎 is saved on that message');
  check(await rowEl.count() === 0, 'desktop: the row closes after a reaction');
  const pills53 = page.locator('[data-testid="reactions"]').filter({ has: page.getByRole('button', { name: /^No: 1/ }) });
  check(await pills53.count() === 1, 'desktop: the 👎 shows under the message with its count');
  // Your own message: the buttons sit on its free side (left), centered.
  const mine = page.locator('.group\\/msg', { hasText: 'Any bounce rates over 2.5%?' });
  await mine.hover(); await wait(200);
  const mb = await mine.boundingBox(), mbar = await mine.locator('[data-testid="msg-actions"]').boundingBox();
  check(mb && mbar && mbar.x + mbar.width <= mb.x + 1 && Math.abs((mbar.y + mbar.height / 2) - (mb.y + mb.height / 2)) <= 3, 'desktop: on your own message the buttons sit beside it, centered');
  // No stray "Update" label on an agent-started message.
  const proactive = page.locator('[data-proactive="true"]', { hasText: 'Heads-up: GMG replied' });
  check(await proactive.count() === 1, 'desktop: the agent-started message shows');
  check(await page.getByText('Update', { exact: true }).count() === 0, 'desktop: no "Update" label at the top of a message');
  // Take your 👍 back on the first answer.
  const yes = page.getByRole('button', { name: /^Yes: 1, yours/ });
  check(await yes.count() === 1, 'desktop: my existing 👍 is highlighted as mine');
  await yes.click();
  await wait(200);
  check(st.reacts.at(-1)?.id === 51 && st.reacts.at(-1)?.emoji === '👍' && await page.getByRole('button', { name: /^Yes: 1, yours/ }).count() === 0, 'desktop: tapping my 👍 again removes it');
  // Picker: maybe.
  await answer.hover(); await wait(150);
  await bar.getByRole('button', { name: 'Add a reaction' }).click();
  await bar.getByRole('button', { name: 'More reactions' }).click();
  await page.getByRole('dialog', { name: 'More reactions' }).getByRole('button', { name: 'React Maybe' }).click();
  await wait(200);
  check(st.reacts.at(-1)?.emoji === '🤔', 'desktop: the picker adds 🤔 (maybe)');
  // Threads.
  const link = page.locator('[data-testid="replies-link"]');
  check(await link.count() === 1 && /2 replies/.test(await link.innerText()), 'desktop: "2 replies" under the parent');
  await link.click();
  const panel = page.locator('[data-testid="thread-panel"]');
  await panel.waitFor({ timeout: 5000 });
  await panel.getByText('Is the first one GMG?').waitFor({ timeout: 5000 }).catch(() => undefined);
  check(page.url().includes('?thread=51'), 'desktop: the address keeps the open thread');
  check(await panel.getByText('Shall I plan the next one for GMG?').isVisible() && await panel.getByText('Is the first one GMG?').isVisible(), 'desktop: the panel shows the message and its replies');
  const pb = await panel.boundingBox();
  check(pb && pb.x > 600 && pb.x + pb.width <= 1280, 'desktop: the thread is a panel beside the chat');
  await panel.getByRole('textbox', { name: 'Reply in thread' }).fill('Which one is next?');
  await panel.getByRole('button', { name: 'Send reply' }).click();
  await panel.getByText('Acme Ops is next at 66%.').waitFor({ timeout: 5000 });
  const ask = st.asks.at(-1);
  check(ask?.replyTo === 51 && ask?.threadId === 5 && ask?.agent === 'Atlas', 'desktop: the reply is sent with replyTo and its chat');
  await wait(200);
  check(/4 replies/.test(await link.innerText()), 'desktop: the main chat count updates to 4 replies');
  await shot(page, 'desktop-thread');
  check(await wide(page) <= 0, 'desktop: no sideways scroll');
  await page.keyboard.press('Escape');
  await wait(200);
  check(await panel.count() === 0 && !page.url().includes('thread='), 'desktop: Escape closes the thread');
  check(errors.length === 0, `desktop: no page errors ${errors.join(' | ')}`);
  await context.close();
}

// ---------- iPhone 13 ----------
{
  const { context, page, errors, st } = await open({ device: 'iPhone 13' });
  const bubble = page.getByText('One: Lumen at 2.9%');
  await bubble.scrollIntoViewIfNeeded();
  const bar = page.locator('.group\\/msg', { hasText: 'One: Lumen at 2.9%' }).locator('[data-testid="msg-actions"]');
  const msgSheet = page.locator('[data-testid="msg-sheet"]');
  check(!(await bar.isVisible()) && await msgSheet.count() === 0, 'phone: nothing shows before the long-press (no hover buttons on a phone)');
  // A long-press: touchstart, hold, touchend.
  const longPress = () => bubble.evaluate(async (el) => {
    const r = el.getBoundingClientRect();
    const t = new Touch({ identifier: Date.now(), target: el, clientX: r.x + 10, clientY: r.y + 5 });
    el.dispatchEvent(new TouchEvent('touchstart', { touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 600));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t], bubbles: true, cancelable: true }));
  });
  await longPress();
  await wait(350);
  check(await msgSheet.count() === 1, 'phone: a long-press opens the reaction sheet');
  const sb = await msgSheet.getByRole('dialog').boundingBox();
  check(sb && sb.x >= 0 && sb.x + sb.width <= 390 && sb.y + sb.height <= 845, 'phone: the sheet sits at the bottom, inside the screen');
  check(await msgSheet.getByRole('button', { name: /^React / }).count() === 6 + 24 && await msgSheet.getByRole('button', { name: 'Reply in thread' }).isVisible(), 'phone: six quick reactions, more, and Reply in thread');
  await shot(page, 'phone-longpress');
  await msgSheet.getByRole('button', { name: 'React Yes, go ahead' }).tap();
  await wait(250);
  check(st.reacts.at(-1)?.emoji === '✅' && st.reacts.at(-1)?.id === 53, 'phone: ✅ saved from the sheet');
  check(await msgSheet.count() === 0, 'phone: the sheet closes after a reaction');
  check(await page.getByRole('button', { name: /^Yes, go ahead: 1, yours/ }).isVisible(), 'phone: ✅ 1 shows under the message');
  // Maybe (from the "more" row).
  await longPress(); await wait(350);
  await msgSheet.getByRole('button', { name: 'React Maybe' }).tap();
  await wait(250);
  check(st.reacts.at(-1)?.emoji === '🤔', 'phone: 🤔 (maybe) from the sheet');
  // Reply opens the thread sheet.
  await longPress(); await wait(350);
  await msgSheet.getByRole('button', { name: 'Reply in thread' }).tap();
  const sheet = page.locator('[data-testid="thread-sheet"]');
  await sheet.waitFor({ timeout: 5000 });
  await wait(300);
  check(page.url().includes('?thread=53'), 'phone: Reply opens the thread of that message');
  check(await sheet.getByText('One: Lumen at 2.9%').isVisible(), 'phone: the sheet shows the message it hangs under');
  await sheet.getByRole('textbox', { name: 'Reply in thread' }).fill('Pause it?');
  await sheet.getByRole('button', { name: 'Send reply' }).tap();
  await wait(600);
  check(st.asks.at(-1)?.replyTo === 53, 'phone: the reply is sent in that thread');
  await shot(page, 'phone-sheet');
  await sheet.getByRole('button', { name: 'Close thread' }).last().tap();
  await wait(250);
  check(await sheet.count() === 0, 'phone: the thread sheet closes');
  // "N replies" opens the sheet too.
  await page.locator('[data-testid="replies-link"]').first().tap();
  await sheet.waitFor({ timeout: 5000 });
  await wait(300);
  check(await sheet.getByText('Is the first one GMG?').isVisible(), 'phone: "N replies" opens the sheet with the replies');
  await shot(page, 'phone-sheet-replies');
  check(await wide(page) <= 0, 'phone: no sideways scroll');
  check(errors.length === 0, `phone: no page errors ${errors.join(' | ')}`);
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
