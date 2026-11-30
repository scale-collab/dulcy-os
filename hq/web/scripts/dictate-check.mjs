// Browser check for HQ Chat dictation (Alex 2026-11-30: "an option between Talk and Send like a microphone
// that is for dictating"). Desktop and iPhone 13: the composer reads Talk · 🎤 · Send; 🎤 records (a fake
// MediaRecorder: webm on desktop, mp4 on the iPhone) with a live timer, ✓ stops and the words go INTO the
// box at the cursor (after the text already there) and are NOT sent; ✕ discards; the time limit stops it;
// a blocked mic and silence are short messages; with speech to text off the button is hidden (Talk stays).
// The real HQ bundle (built: `npm run build`, served by `vite preview`), every /hq/api call answered here.
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5183 node hq/web/scripts/dictate-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;

const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5183';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const HEARD = 'please draft the follow-up for Acme';

async function open({ device, dictate = { on: true, reason: '', maxSeconds: 120, perHour: 60 }, heard = HEARD, deny = false }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const seen = { dictate: [], sent: [] };
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/hq/api', '');
    const ok = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/chat/latest') return ok({ agent: 'Ada', threadId: null });
    if (p === '/chat/suggestions') return ok({ agent: 'Ada', date: '2026-11-30', questions: [] });
    if (p === '/chat/threads') return ok({ threads: [] });
    if (p === '/chat/files/limits') return ok({ maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: ['png', 'pdf'] });
    if (p === '/voice/status') return ok({ on: true, reason: '', maxSeconds: 60, turnsPerHour: 60, dictate });
    if (p === '/voice/dictate') {
      const b = JSON.parse(req.postData() ?? '{}');
      seen.dictate.push({ mime: b.mime, seconds: b.seconds, bytes: Buffer.from(String(b.audio ?? ''), 'base64').length });
      await wait(150);
      return ok(heard ? { text: heard } : { text: '', empty: true });
    }
    if (p === '/chat' && req.method() === 'POST') { seen.sent.push(JSON.parse(req.postData() ?? '{}')); return ok({ threadId: 1, agent: 'Ada' }); }
    return ok({});
  });
  await page.addInitScript(({ mp4, deny }) => {
    class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() { this.readyState = 2; } }
    window.EventSource = FakeES;
    window.__mic = { opened: 0, stopped: 0, started: 0 };
    const wanted = mp4 ? 'audio/mp4' : 'audio/webm';
    class FakeRecorder {
      static isTypeSupported(t) { return t.split(';')[0] === wanted; }
      constructor(_s, o) { this.mimeType = o?.mimeType ?? wanted; this.state = 'inactive'; }
      start() { this.state = 'recording'; window.__mic.started++; }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        setTimeout(() => { this.ondataavailable?.({ data: new Blob([new Uint8Array(3000).fill(5)], { type: this.mimeType }) }); this.onstop?.(); }, 20);
      }
    }
    window.MediaRecorder = FakeRecorder;
    const media = {
      async getUserMedia() {
        if (deny) { const e = new Error('Permission denied'); e.name = 'NotAllowedError'; throw e; }
        window.__mic.opened++;
        return { getTracks: () => [{ stop() { window.__mic.stopped++; } }] };
      },
    };
    Object.defineProperty(navigator, 'mediaDevices', { value: media, configurable: true });
  }, { mp4: Boolean(device), deny });
  await page.goto(`${BASE}/hq/#/chat/Ada/new`);
  await page.getByLabel('Message Ada').waitFor({ timeout: 10_000 });
  return { context, page, errors, seen };
}
const box = (page) => page.getByLabel('Message Ada');
const mic = (page) => page.getByRole('button', { name: 'Dictate' });
const mics = (page) => page.evaluate(() => window.__mic);

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'iPhone 13' : 'desktop';
  // 1. Order, record, timer, ✓ → the words are in the box, not sent.
  {
    const { context, page, errors, seen } = await open({ device });
    await mic(page).waitFor({ timeout: 5_000 });
    const talk = await page.getByRole('button', { name: 'Talk to Ada' }).boundingBox();
    const dic = await mic(page).boundingBox();
    const send = await page.getByRole('button', { name: 'Send' }).boundingBox();
    check(talk && dic && send && talk.x < dic.x && dic.x < send.x && Math.abs(talk.y + talk.height - (dic.y + dic.height)) < 2 && Math.abs(dic.y - send.y) < 2, `${label}: the composer reads Talk · 🎤 · Send on one row`);
    check(dic && dic.width >= 44 && dic.height >= 44, `${label}: 🎤 is a 44px tap target`);
    const boxW = (await box(page).boundingBox())?.width ?? 0;
    check(boxW >= 90, `${label}: the message box keeps room to type (${Math.round(boxW)}px)`);

    await box(page).fill('Hi Ada.');
    await mic(page).click();
    const pill = page.getByTestId('dictate-recording');
    await pill.waitFor({ timeout: 3_000 });
    check(await pill.isVisible() && await page.getByRole('button', { name: 'Stop and insert text' }).isVisible() && await page.getByRole('button', { name: 'Cancel dictation' }).isVisible(), `${label}: recording shows the timer, ✓ and ✕`);
    const t0 = await page.getByTestId('dictate-timer').textContent();
    await wait(1_300);
    const t1 = await page.getByTestId('dictate-timer').textContent();
    check(t0 === '0:00' && t1 === '0:01', `${label}: the timer runs (${t0} → ${t1}) of 2:00 (${(await pill.textContent())?.includes('2:00')})`);
    const pb = await pill.boundingBox(); const vw = page.viewportSize().width;
    check(pb && pb.x >= 0 && pb.x + pb.width <= vw, `${label}: the recording pill fits on screen`);
    await page.getByRole('button', { name: 'Stop and insert text' }).click();
    await page.waitForFunction((h) => document.querySelector('[aria-label="Message Ada"]')?.value.includes(h), HEARD, { timeout: 5_000 }).catch(() => undefined);
    check(await box(page).inputValue() === `Hi Ada. ${HEARD}`, `${label}: the words are added after the text already there ("${await box(page).inputValue()}")`);
    check(seen.dictate.length === 1 && seen.dictate[0].mime.split(';')[0] === (device ? 'audio/mp4' : 'audio/webm') && seen.dictate[0].seconds >= 1 && seen.dictate[0].bytes === 3000, `${label}: one clip sent to /voice/dictate (${JSON.stringify(seen.dictate[0])})`);
    check(seen.sent.length === 0, `${label}: NOT sent to the chat`);
    check(await page.getByRole('button', { name: 'Send' }).isEnabled(), `${label}: Send is ready for Alex to press`);
    const m = await mics(page);
    check(m.opened === 1 && m.stopped === 1, `${label}: the mic is closed after the clip (${JSON.stringify(m)})`);
    check(await mic(page).isVisible() && !(await pill.count()), `${label}: back to the 🎤 button`);
    // Edit, then Send: the edited text goes.
    await box(page).fill(`${await box(page).inputValue()} today`);
    await page.getByRole('button', { name: 'Send' }).click();
    await wait(400);
    check(seen.sent[0]?.message === `Hi Ada. ${HEARD} today`, `${label}: Send sends the edited text`);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(wide <= 0, `${label}: no sideways scroll (${wide}px)`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2. ✕ discards: nothing transcribed, the box unchanged, the mic closed.
  {
    const { context, page, seen } = await open({ device });
    await mic(page).waitFor({ timeout: 5_000 });
    await box(page).fill('Keep this');
    await mic(page).click();
    await page.getByRole('button', { name: 'Cancel dictation' }).click();
    await wait(400);
    const m = await mics(page);
    check(seen.dictate.length === 0 && await box(page).inputValue() === 'Keep this' && m.stopped === 1, `${label}: ✕ discards the clip (nothing sent, box unchanged, mic closed)`);
    check(await mic(page).isVisible(), `${label}: after ✕ the 🎤 is back`);
    await context.close();
  }
  // 3. Mic blocked: a short message, the rest keeps working.
  {
    const { context, page, errors, seen } = await open({ device, deny: true });
    await mic(page).waitFor({ timeout: 5_000 });
    await box(page).fill('typed');
    await mic(page).click();
    const alert = page.getByRole('alert');
    await alert.waitFor({ timeout: 3_000 }).catch(() => undefined);
    check((await alert.textContent() ?? '').includes('microphone is blocked'), `${label}: mic denied → "${(await alert.textContent() ?? '').slice(0, 60)}…"`);
    check(await box(page).inputValue() === 'typed' && seen.dictate.length === 0, `${label}: mic denied → the box is untouched`);
    check(await page.getByRole('button', { name: 'Talk to Ada' }).isVisible() && await page.getByRole('button', { name: 'Send' }).isEnabled(), `${label}: mic denied → Talk and Send still there`);
    check(!errors.length, `${label}: mic denied → no page errors ${errors.join(' | ')}`);
    await context.close();
  }
}

// 4. Insert at the cursor (desktop): the words go where the cursor was.
{
  const { context, page } = await open({});
  await mic(page).waitFor({ timeout: 5_000 });
  await box(page).fill('Hello world');
  await box(page).evaluate((el) => { el.focus(); el.setSelectionRange(5, 5); });
  await mic(page).click();
  await page.getByRole('button', { name: 'Stop and insert text' }).click();
  await page.waitForFunction((h) => document.querySelector('[aria-label="Message Ada"]')?.value.includes(h), HEARD, { timeout: 5_000 }).catch(() => undefined);
  check(await box(page).inputValue() === `Hello ${HEARD} world`, `desktop: inserted at the cursor ("${await box(page).inputValue()}")`);
  await context.close();
}
// 5. The time limit stops it and writes it down.
{
  const { context, page, seen } = await open({ dictate: { on: true, reason: '', maxSeconds: 2, perHour: 60 } });
  await mic(page).waitFor({ timeout: 5_000 });
  await mic(page).click();
  await wait(3_000);
  check(seen.dictate.length === 1 && seen.dictate[0].seconds <= 2 && await box(page).inputValue() === HEARD, `desktop: auto-stop at the limit (${JSON.stringify(seen.dictate[0])})`);
  await context.close();
}
// 6. Silence: a short message, the box untouched.
{
  const { context, page, seen } = await open({ heard: '' });
  await mic(page).waitFor({ timeout: 5_000 });
  await mic(page).click();
  await page.getByRole('button', { name: 'Stop and insert text' }).click();
  await page.getByRole('alert').waitFor({ timeout: 3_000 }).catch(() => undefined);
  check(seen.dictate.length === 1 && (await page.getByRole('alert').textContent() ?? '').includes("didn't catch") && await box(page).inputValue() === '', 'desktop: silence → "didn\'t catch any words", box untouched');
  await context.close();
}
// 7. Speech to text off on the server: no 🎤, Talk and Send unchanged.
for (const device of [null, 'iPhone 13']) {
  const { context, page } = await open({ device, dictate: { on: false, reason: 'Dictation needs the OpenAI key on the server (OPENAI_API_KEY).', maxSeconds: 120, perHour: 60 } });
  await wait(800);
  check(!(await mic(page).count()) && await page.getByRole('button', { name: 'Talk to Ada' }).isVisible() && await page.getByRole('button', { name: 'Send' }).isVisible(), `${device ? 'iPhone 13' : 'desktop'}: speech to text off → no 🎤, Talk and Send stay`);
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
