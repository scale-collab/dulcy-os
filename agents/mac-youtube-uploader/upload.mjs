// Sienna's YouTube uploader on Alex's Mac (Alex, 2026-12-07: "have Claude take care of the browser and open up
// YouTube Studio, make sure it's selected to my account, and then upload it").
// Claude in Chrome can only put files under 10 MB into a page, so this script does the upload itself: it drives
// a separate Chrome window (its own profile, signed in to YouTube once by Alex) with Playwright.
//
//   node upload.mjs <job.json>        upload one video (run.sh's Claude writes the job)
//   node upload.mjs --login           open the uploader's Chrome window so Alex can sign in to YouTube once
//
// job.json: { id, title, description, channelId, channelName, videoUrl, thumbnailUrl, visibility, scheduleAt }
//   visibility: "public" | "private" | "unlisted" | "schedule" (scheduleAt = ISO time, shown in New York time)
// Prints one last line: RESULT {"ok":true,"url":"https://youtu.be/…","visibility":"…","note":"…"}
//                  or   RESULT {"ok":false,"error":"…","mayHaveUploaded":true|false}
// Never types a password. Never touches any other video. Saves screenshots to logs/ on failure.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const DIR = '/Users/alexwoung/dulcy-agents/youtube-uploader';
const PROFILE = path.join(DIR, 'chrome-profile');
const WORK = path.join(DIR, 'work');
const LOGS = path.join(DIR, 'logs');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const result = (o) => { console.log(`RESULT ${JSON.stringify(o)}`); };

async function browser() {
  return chromium.launchPersistentContext(PROFILE, {
    channel: 'chrome', headless: false, viewport: { width: 1400, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled'],
  });
}

if (process.argv[2] === '--login') {
  // Alex signs in by hand in this window; it closes by itself once YouTube Studio is open (or after 10 minutes).
  const ctx = await browser();
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto('https://studio.youtube.com/');
  log('Sign in to YouTube in this Chrome window. It closes by itself once YouTube Studio opens.');
  const end = Date.now() + 10 * 60_000;
  while (Date.now() < end) {
    if (/^https:\/\/studio\.youtube\.com\/channel\//.test(page.url())) { log('Signed in:', page.url()); await page.waitForTimeout(3000); break; }
    await page.waitForTimeout(2000);
  }
  await ctx.close();
  process.exit(0);
}

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let uploading = false;
let ctx;
let page;
try {
  for (const k of ['id', 'title', 'description', 'channelId', 'videoUrl', 'visibility']) if (!job[k]) throw new Error(`job has no ${k}`);
  if (!/^rec[A-Za-z0-9]{14}$/.test(job.id)) throw new Error('bad record id');
  if (!/^UC[\w-]{22}$/.test(job.channelId)) throw new Error('bad channel id');
  if (!['public', 'private', 'unlisted', 'schedule'].includes(job.visibility)) throw new Error('bad visibility');
  // YouTube refuses < and > and limits title 100 / description 5000 characters.
  const title = String(job.title).replace(/[<>]/g, '').trim();
  // The description is an Airtable rich-text field: it escapes markdown characters ("***" comes back as "\*\*\*").
  // Take those backslashes out so YouTube shows the text as typed (2026-12-09).
  const description = String(job.description).replace(/\\([*_#~`>\[\]()\\-])/g, '$1').replace(/[<>]/g, '').trim();
  if (title.length > 100) throw new Error(`title is ${title.length} characters; YouTube allows 100`);
  if (description.length > 5000) throw new Error(`description is ${description.length} characters; YouTube allows 5000`);

  fs.mkdirSync(WORK, { recursive: true });
  const video = path.join(WORK, `${job.id}.mp4`);
  log('Downloading the video…');
  await download(job.videoUrl, video);
  const mb = fs.statSync(video).size / 1e6;
  if (mb < 1) throw new Error(`the downloaded video is only ${mb.toFixed(2)} MB; the Frame.io link may have expired`);
  log(`Video: ${mb.toFixed(0)} MB`);
  let thumb = '';
  if (job.thumbnailUrl) {
    thumb = path.join(WORK, `${job.id}-thumb`);
    await download(job.thumbnailUrl, thumb);
    // YouTube takes JPG/PNG up to 2 MB: always hand it a JPG of at most 1280 px.
    const jpg = `${thumb}.jpg`;
    execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', '-Z', '1280', thumb, '--out', jpg], { stdio: 'ignore' });
    thumb = jpg;
  }

  ctx = await browser();
  page = ctx.pages()[0] ?? await ctx.newPage();
  page.setDefaultTimeout(60_000);
  await page.goto(`https://studio.youtube.com/channel/${job.channelId}/videos/upload?d=ud`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
  if (/accounts\.google\.com/.test(page.url())) throw new Error('BLOCKED: YouTube login needed (run: node upload.mjs --login)');
  if (!page.url().includes(job.channelId)) throw new Error(`YouTube Studio did not open the ${job.channelName || job.channelId} channel (it opened ${page.url()})`);
  log('YouTube Studio open on', job.channelName || job.channelId);

  let input = page.locator('input[type=file][name=Filedata]');
  if (!(await input.count())) {
    await page.locator('#create-icon').click();
    await page.locator('#text-item-0').click();
    input = page.locator('input[type=file][name=Filedata]');
  }
  await input.waitFor({ state: 'attached' });
  await input.setInputFiles(video);
  uploading = true;
  log('Upload started');

  const titleBox = page.locator('#title-textarea #textbox');
  await titleBox.waitFor();
  await page.waitForTimeout(1500);
  await titleBox.fill(title);
  await page.locator('#description-textarea #textbox').fill(description);
  log('Title and description typed');

  let note = '';
  if (thumb) {
    const t = page.locator('input#file-loader');
    if (await t.count()) { await t.setInputFiles(thumb); log('Thumbnail added'); }
    else note += 'Thumbnail not added (this channel cannot set custom thumbnails yet). ';
  }
  await page.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').click();

  // The link appears once YouTube gives the upload an id.
  let url = '';
  for (let i = 0; i < 60 && !url; i++) {
    // 2026-12-09: YouTube's link box no longer matched '.video-url-fadeable a'; any youtu.be link in the dialog works.
    url = (await page.locator('ytcp-uploads-dialog a[href*="youtu.be/"], .video-url-fadeable a, a[href*="youtu.be/"]').first().getAttribute('href', { timeout: 2000 }).catch(() => '')) || '';
    if (!url) await page.waitForTimeout(2000);
  }
  if (!url) throw new Error('YouTube did not show the video link');
  log('Video link:', url);

  for (let i = 0; i < 3; i++) { await page.locator('#next-button').click(); await page.waitForTimeout(1500); }

  let visibility = job.visibility;
  if (visibility === 'schedule') {
    try { await schedule(page, job.scheduleAt); }
    catch (e) {
      visibility = 'private';
      note += `Scheduling did not work (${e.message.slice(0, 80)}), so it was left Private: set the time in YouTube Studio. `;
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  if (visibility !== 'schedule') await page.locator(`tp-yt-paper-radio-button[name="${visibility.toUpperCase()}"]`).click();
  log('Visibility:', visibility);

  // Never close before the upload has finished, or YouTube drops it.
  const end = Date.now() + 90 * 60_000;
  for (;;) {
    const label = (await page.locator('ytcp-video-upload-progress .progress-label, .progress-label').first().textContent({ timeout: 2000 }).catch(() => '')) || '';
    if (label && !/upload(ing)?\s*\d|uploading/i.test(label)) { log('Upload status:', label.trim()); break; }
    if (Date.now() > end) throw new Error('the upload took more than 90 minutes');
    await page.waitForTimeout(5000);
  }
  // 2026-12-09: "What I'd Tell Myself" reported success but stayed a Draft in YouTube Studio. Now: a screenshot
  // before and after Done, Done must be enabled, and the upload window must close (= YouTube saved it).
  await page.screenshot({ path: path.join(LOGS, `before-done-${job.id}.png`) }).catch(() => {});
  const done = page.locator('#done-button');
  if ((await done.getAttribute('aria-disabled').catch(() => '')) === 'true') throw new Error('YouTube did not accept the visibility or schedule (Done is greyed out); the video is a Draft in YouTube Studio');
  await done.click();
  // YouTube may answer Schedule/Publish with "We're still checking your content" → Got it (seen 2026-12-09):
  // the video is only saved once that box is closed.
  let saved = false;
  // 2026-12-10: "$1,000" was saved and scheduled but YouTube took longer than 45 s to confirm: wait up to 3 minutes.
  for (let i = 0; i < 120 && !saved; i++) {
    const gotIt = page.getByRole('button', { name: /^got it$/i });
    if (await gotIt.first().isVisible().catch(() => false)) { await gotIt.first().click().catch(() => {}); log('Pressed "Got it" on YouTube\'s "still checking your content" box'); }
    // Saved = YouTube's own confirmation box ("Video processing … will be set to public on …", "Video published",
    // "Video scheduled"), or the upload window gone. 2026-12-09: Full-Time was saved but Done still counted as visible.
    saved = await page.getByText(/will be set to (public|private|unlisted)|video (processing|published|scheduled)|scheduled for/i).first().isVisible().catch(() => false)
      || !(await done.isVisible().catch(() => false));
    if (!saved) await page.waitForTimeout(1500);
  }
  await page.screenshot({ path: path.join(LOGS, `after-done-${job.id}.png`) }).catch(() => {});
  if (!saved) throw new Error(`YouTube did not confirm the save within 3 minutes; check YouTube Studio (it may be scheduled anyway)${url ? `: ${url}` : ''}`);
  log('Saved by YouTube');
  await page.waitForTimeout(10_000); // let YouTube finish saving before the window closes
  await page.locator('ytcp-video-share-dialog #close-button, ytcp-uploads-still-processing-dialog #close-button').first().click().catch(() => {});
  uploading = false;
  result({ ok: true, url, visibility, note: note.trim() });
  for (const f of [video, thumb, thumb && thumb.replace(/\.jpg$/, '')]) if (f) fs.rmSync(f, { force: true });
} catch (e) {
  if (page) await page.screenshot({ path: path.join(LOGS, `failed-${job.id}-${Date.now()}.png`) }).catch(() => {});
  result({ ok: false, error: String(e.message || e).slice(0, 300), mayHaveUploaded: uploading });
  process.exitCode = 1;
} finally {
  if (ctx) await ctx.close().catch(() => {});
}

async function download(url, to) {
  if (!/^https:\/\//.test(url)) throw new Error('download link is not https');
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(to));
}

async function schedule(p, iso) {
  const at = new Date(iso);
  if (!(at.getTime() > Date.now() + 15 * 60_000)) throw new Error('the schedule time is in the past');
  const ny = (o) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', ...o }).format(at);
  const date = ny({ month: 'short', day: 'numeric', year: 'numeric' }); // "Dec 8, 2026"
  const time = ny({ hour: 'numeric', minute: '2-digit', hour12: true }); // "3:00 PM"
  await p.locator('#second-container-expand-button').click();
  await p.locator('#datepicker-trigger').click();
  const d = p.locator('ytcp-date-picker tp-yt-paper-input input').first();
  await d.fill(date); await d.press('Enter');
  await p.waitForTimeout(800);
  const t = p.locator('#time-of-day-container input').first();
  await t.fill(time); await t.press('Enter');
  await p.waitForTimeout(800);
  log('Scheduled for', date, time, '(New York time; YouTube uses the channel\'s own time zone setting)');
}
