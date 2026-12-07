// Safe check for the YouTube uploader: opens each channel's upload screen in the uploader's Chrome window and
// reports whether it is signed in, on the right channel, and the upload box is there. Selects no file, uploads nothing.
//   node check.mjs
import { chromium } from 'playwright';
const PROFILE = '/Users/alexwoung/dulcy-agents/youtube-uploader/chrome-profile';
const CHANNELS = { 'Alex Woung': 'UCy81ZFFJdQrAZydCV9XJ4kw', 'Alex Woung Raw': 'UCfXiWoFAPrs2Ll-Ecj-cSJQ' };
const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chrome', headless: false, viewport: { width: 1400, height: 900 },
  ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled'],
});
const page = ctx.pages()[0] ?? await ctx.newPage();
for (const [name, id] of Object.entries(CHANNELS)) {
  await page.goto(`https://studio.youtube.com/channel/${id}/videos/upload?d=ud`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(7000);
  const url = page.url();
  const signedIn = !/accounts\.google\.com/.test(url);
  const onChannel = url.includes(id);
  const box = await page.locator('input[type=file][name=Filedata]').count();
  console.log(`${name}: signed in ${signedIn ? 'yes' : 'NO'} · right channel ${onChannel ? 'yes' : `NO (${url})`} · upload box ${box ? 'yes' : 'NO'}`);
}
await ctx.close();
