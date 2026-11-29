// Browser check for the first "Call Ada" tap on a phone (Alex, iPhone 2026-11-29: "When I click Call Ada
// from the home screen on mobile for the first time it just closes out instantly, and then I have to
// click Call again") and for the call greeting ("good morning, Alexander, what can I do to help").
// iPhone 13 emulation, the real HQ bundle (built: `npm run build`, served by `vite preview`), every
// /hq/api call answered here (nothing reaches a server). The first visit is reproduced as it happens:
// Today's data is slow, the call is tapped before it arrives, the microphone permission prompt is up
// for ~1.5 s (getUserMedia waits; the page gets blur + visibilitychange meanwhile), then it is allowed.
//   (cd hq/web && npm run build && npx vite preview --port 5181 --strictPort) &
//   node hq/web/scripts/voice-call-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;

const BASE = process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5181';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--autoplay-policy=no-user-gesture-required'] });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A greeting as the server sends it: the text line, then 0.6 s of PCM in 0.1 s lines, then the end. */
function greetBody(text, threadId) {
  const pcm = Buffer.alloc(28_800); for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(3000, i);
  const lines = [{ greet: text, threadId, messageId: 41 }];
  for (let o = 0; o < pcm.length; o += 4800) lines.push({ part: 0, audio: pcm.subarray(o, o + 4800).toString('base64') });
  lines.push({ part: 0, end: true }, { audioEnd: true, parts: 1, rate: 24000 });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

/**
 * One phone, first visit. mic: 'grant' | 'deny'; promptMs: how long the permission prompt is up.
 * todayMs: how long Today's data takes (the first visit on a phone: slow).
 */
async function run({ mic = 'grant', promptMs = 1500, todayMs = 1200, greet = true } = {}) {
  const context = await browser.newContext({ ...devices['iPhone 13'], permissions: [] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const calls = { greet: [], turn: 0 };
  await context.route('**/hq/api/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname.replace('/hq/api', '');
    const ok = (body, ms = 0) => wait(ms).then(() => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/today') return ok({ brief: null, team: [], decisions: {}, needs: { top: [], counts: { total: 0, now: 0, later: 0 }, errors: [] }, reports: [] }, todayMs);
    if (p === '/voice/status') return ok({ on: true, reason: '', maxSeconds: 60, turnsPerHour: 60 });
    if (p === '/chat/latest') return ok({ agent: 'Ada', threadId: 9 }, 300);
    if (p === '/voice/greet') {
      const b = JSON.parse(route.request().postData() ?? '{}'); calls.greet.push(b);
      if (b.prepare) return ok({ prepared: true });
      if (!greet) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' });
      return wait(150).then(() => route.fulfill({ status: 200, contentType: 'application/x-ndjson', body: greetBody('Good afternoon, Alexander. What can I do for you?', b.threadId ?? 12) }));
    }
    if (p === '/voice/turn') { calls.turn++; return route.fulfill({ status: 500, body: '{}' }); }
    if (p === '/events') return route.fulfill({ status: 204, body: '' });
    return ok({});
  });
  await page.addInitScript(({ mic, promptMs }) => {
    const w = window;
    // iPhone Safari 17+: the Audio Session API.
    Object.defineProperty(navigator, 'audioSession', { value: { type: 'auto' }, configurable: true });
    w.__log = []; w.__plays = []; w.__tapAt = null;
    // When the Call tap really happened (Playwright waits for the button to settle before it taps).
    document.addEventListener("click", () => { if (w.__tapAt === null) w.__tapAt = performance.now(); }, true);
    // The first getUserMedia shows the permission prompt: the page loses focus and is reported hidden
    // until it is answered. Then: allowed (a fake mic, silent) or denied.
    navigator.mediaDevices.getUserMedia = () => new Promise((resolve, reject) => {
      w.__log.push(['gum', performance.now()]);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('blur'));
      setTimeout(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus'));
        if (mic === 'deny') { reject(new DOMException('Permission denied', 'NotAllowedError')); return; }
        const ac = new AudioContext(); const d = ac.createMediaStreamDestination(); const o = ac.createOscillator(); const g = ac.createGain(); g.gain.value = 0;
        o.connect(g); g.connect(d); o.start(); resolve(d.stream);
      }, promptMs);
    });
    // The greeting's sound (24 kHz pieces) as it starts.
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, ...r) {
      if (this.buffer?.sampleRate === 24000) w.__plays.push({ at: performance.now(), when, ctxNow: this.context.currentTime });
      return start.call(this, when, ...r);
    };
  }, { mic, promptMs });
  await page.goto(`${BASE}/hq/`);
  const callBtn = page.getByRole('button', { name: /Call Ada/ });
  await callBtn.waitFor({ timeout: 10_000 });
  await callBtn.tap();
  return { context, page, errors, calls };
}

const dialog = (page) => page.locator('[role="dialog"][aria-label="Voice with Ada"]');
const times = (page) => page.evaluate(() => ({ tap: window.__tapAt, plays: window.__plays, gum: window.__log }));

// 1. The first tap, before Today has loaded, with the permission prompt up for 3 s: the call stays open.
{
  const { context, page, errors, calls } = await run({ mic: 'grant', promptMs: 3000, todayMs: 2500 });
  await wait(200);
  check(await dialog(page).isVisible(), 'first tap: the call screen opens');
  check(!(await page.getByText('Ada\'s morning brief').isVisible()), 'first tap: Today is still loading');
  await page.getByText('Ada\'s morning brief').waitFor({ timeout: 5_000 }); // arrives while the permission prompt is up
  await wait(100);
  check(await dialog(page).isVisible(), 'first tap: the call screen is still open after Today loaded (it closed here before the fix)');
  await page.waitForFunction(() => window.__log.length && performance.now() > window.__log[0][1] + 3200);
  check(await dialog(page).isVisible(), 'first tap: still open after the permission prompt and its blur / hidden events');
  await wait(800);
  const status = await dialog(page).locator('[aria-live="polite"]').first().innerText({ timeout: 2_000 }).catch(() => 'closed');
  check(/Listening|Speaking/.test(status), `first tap: the call is live (${status.replace(/\s+/g, ' ').trim()})`);
  // 2. The greeting: asked once for this call, spoken in the agent's voice, shown as Ada's first line.
  const real = calls.greet.filter((b) => !b.prepare);
  check(real.length === 1 && typeof real[0].callId === 'string' && real[0].agent === 'Ada', `greeting asked once for this call (${real.length})`);
  check(real[0]?.threadId === 9 || real[0]?.latest === true, 'the greeting goes to Ada\'s latest chat');
  check(calls.greet.some((b) => b.prepare && b.agent === 'Ada'), 'the next greeting was prepared when the Call button showed');
  check(await dialog(page).getByText('Good afternoon, Alexander. What can I do for you?').isVisible(), 'the greeting shows in the call transcript');
  const t = await times(page);
  check(!!t.plays[0], 'the greeting is played');
  if (t.plays[0]) {
    const granted = t.gum[0][1] + 3000;
    console.log(`     first call: greeting starts ${Math.round(t.plays[0].at - granted)} ms after the mic was allowed (${Math.round(t.plays[0].at - t.tap)} ms after the tap; the prompt was up 3 s)`);
    check(t.plays[0].at - granted < 1000, 'the greeting starts within 1 s of the mic being allowed');
  }
  check(!errors.length, `no page errors ${errors.join(' | ')}`);
  await page.getByRole('button', { name: /^End$/ }).tap();
  await wait(300);
  check(!(await dialog(page).isVisible()), 'End closes the call');
  await context.close();
}

// 3. Permission denied: a clear message on the call screen, which stays until Close.
{
  const { context, page } = await run({ mic: 'deny', promptMs: 800, todayMs: 100 });
  await wait(1500);
  check(await dialog(page).isVisible(), 'denied: the call screen stays open');
  check(await dialog(page).getByText(/may not use the microphone/).isVisible(), 'denied: it says how to allow the microphone');
  check(await page.getByRole('button', { name: /^Close$/ }).isVisible(), 'denied: the button says Close');
  await context.close();
}

// 4. Later calls (the mic already allowed, Today loaded): the greeting starts within ~1 s of the tap.
{
  const { context, page } = await run({ mic: 'grant', promptMs: 100, todayMs: 50 });
  await wait(1500);
  const t = await times(page);
  check(!!t.plays[0], 'later call: the greeting is played');
  if (t.plays[0]) { console.log(`     later call: greeting starts ${Math.round(t.plays[0].at - t.tap)} ms after the tap`); check(t.plays[0].at - t.tap < 1000, 'later call: greeting within 1 s of the tap'); }
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
