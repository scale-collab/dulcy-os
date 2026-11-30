// Browser check for HQ Chat files (Alex 2026-11-29): attach documents, photos and PDFs to a chat message
// (📎, paste, drop), chips with name / size / remove, thumbnails in the thread, and a file an agent sent back
// shown as a card with Open and Download. Owner only.
// The real HQ bundle (built: `npm run build`, served by `vite preview`), every /hq/api call answered here
// (nothing reaches a server).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5183 node hq/web/scripts/chat-files-check.mjs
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

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const file = (id, name, kind, size, direction = 'in', uploader = 'Alex') => ({ id, name, mime: kind === 'image' ? 'image/png' : 'application/pdf', kind, size, direction, uploader, created: '2026-11-29T18:00:00Z' });

async function open({ device, role = 'owner', limits = { maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'docx', 'xlsx', 'csv', 'txt', 'md'] } }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const seen = { uploads: [], removed: [], sent: [] };
  let nextId = 10;
  let thread = null;
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname.replace('/hq/api', '');
    const ok = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role } });
    if (p === '/chat/latest') return ok({ agent: 'Ada', threadId: null });
    if (p === '/chat/suggestions') return ok({ agent: 'Ada', date: '2026-11-29', questions: [] });
    if (p === '/chat/threads') return ok({ threads: thread ? [{ id: 1, agent: 'Ada', askedBy: 'user', parentId: null, title: 'Files', updated: '2026-11-29T18:00:00Z', opened: null, archived: false, mine: true, messages: 2 }] : [] });
    if (p === '/chat/files/limits') return role === 'owner' ? ok(limits) : ok({ error: 'owner only' }, 403);
    if (p === '/chat/files' && req.method() === 'POST') {
      const name = u.searchParams.get('name');
      const body = req.postDataBuffer() ?? Buffer.alloc(0);
      seen.uploads.push({ name, size: body.length, type: req.headers()['content-type'] });
      const kind = /\.(png|jpe?g|gif|webp)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : 'txt';
      return ok({ file: file(nextId++, name, kind, body.length) });
    }
    let m = /^\/chat\/files\/(\d+)\/remove$/.exec(p);
    if (m) { seen.removed.push(Number(m[1])); return ok({ ok: true }); }
    m = /^\/chat\/files\/(\d+)$/.exec(p);
    if (m) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX });
    if (p === '/chat' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() ?? '{}');
      seen.sent.push(b);
      const files = (b.files ?? []).map((id) => seen.uploads.length && file(id, id === 10 ? 'shot.png' : 'brief.pdf', id === 10 ? 'image' : 'pdf', 1234));
      thread = {
        id: 1, agent: 'Ada', askedBy: 'user', parentId: null, title: 'Files', archived: false, mine: true, children: [],
        messages: [
          { id: 1, role: 'user', author: 'Alex', text: b.message, sources: [], tools: [], created: '2026-11-29T18:00:00Z', files },
          { id: 2, role: 'assistant', author: 'Ada', text: 'Here is the report. Sources: Airtable Campaigns', sources: ['Airtable Campaigns'], tools: [], created: '2026-11-29T18:00:05Z', files: [file(90, 'GMG November report.pdf', 'pdf', 48_213, 'out', 'Ada')] },
        ],
      };
      return ok({ threadId: 1, agent: 'Ada' });
    }
    if (p === '/chat/threads/1') return ok({ thread });
    return ok({});
  });
  await page.addInitScript(() => {
    class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() { this.readyState = 2; } }
    window.EventSource = FakeES;
  });
  await page.goto(`${BASE}/hq/#/chat/Ada/new`);
  await page.getByLabel('Message Ada').waitFor({ timeout: 10_000 });
  return { context, page, errors, seen };
}
const input = (page) => page.locator('[data-testid="chat-file-input"]');
const chips = (page) => page.getByRole('list', { name: 'Attached files' }).getByRole('listitem');

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  // 1. 📎 → two files → chips → remove one → send → thumbnails + the agent's file card.
  {
    const { context, page, errors, seen } = await open({ device });
    check(await page.getByRole('button', { name: 'Attach files' }).isVisible(), `${label}: the 📎 button is in the composer`);
    check((await input(page).getAttribute('accept'))?.includes('image/*'), `${label}: the file input offers camera / photo library (image/*)`);
    await input(page).setInputFiles([
      { name: 'shot.png', mimeType: 'image/png', buffer: PNG_1PX },
      { name: 'brief.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') },
      { name: 'extra.txt', mimeType: 'text/plain', buffer: Buffer.from('remove me') },
    ]);
    await page.getByText('extra.txt').waitFor({ timeout: 5_000 });
    await wait(400);
    check(await chips(page).count() === 3, `${label}: three chips with name and size`);
    check(await chips(page).filter({ hasText: 'shot.png' }).locator('img').count() === 1, `${label}: the photo chip has a thumbnail`);
    check(seen.uploads.length === 3 && seen.uploads.every((x) => x.type === 'application/octet-stream'), `${label}: uploaded as raw bytes (${seen.uploads.length})`);
    await page.getByRole('button', { name: 'Remove extra.txt' }).click();
    await wait(300);
    check(await chips(page).count() === 2 && seen.removed.includes(12), `${label}: remove drops the chip and the upload`);
    await page.getByLabel('Message Ada').fill('What is in these?');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByText('Here is the report.').waitFor({ timeout: 5_000 });
    check(JSON.stringify(seen.sent[0]?.files) === '[10,11]', `${label}: the message carries the two file ids`);
    check(await chips(page).count() === 0, `${label}: the chips are cleared after sending`);
    const thumb = page.locator('a[href="/hq/api/chat/files/10?inline=1"] img');
    check(await thumb.isVisible(), `${label}: the photo shows as a thumbnail in the thread`);
    check(await page.getByText('brief.pdf').isVisible(), `${label}: the PDF shows as a file card under the question`);
    const card = page.locator('div', { hasText: 'GMG November report.pdf' }).filter({ has: page.getByRole('link', { name: 'Open' }) }).last();
    check(await card.getByText('from Ada').isVisible(), `${label}: the agent's file card says who sent it`);
    check(await card.getByRole('link', { name: 'Open' }).getAttribute('href') === '/hq/api/chat/files/90?inline=1', `${label}: Open opens the file inline`);
    const dl = card.getByRole('link', { name: 'Download GMG November report.pdf' });
    check(await dl.getAttribute('href') === '/hq/api/chat/files/90' && await dl.getAttribute('download') === 'GMG November report.pdf', `${label}: Download downloads it`);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(wide <= 0, `${label}: no sideways scroll (${wide}px)`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2. HEIC this browser cannot read, a file over the limit, a type HQ does not take: clear errors, nothing uploaded.
  {
    const { context, page, seen } = await open({ device, limits: { maxBytes: 1000, perMessage: 5, extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'docx', 'xlsx', 'csv', 'txt', 'md'] } });
    await input(page).setInputFiles([
      { name: 'IMG_0001.HEIC', mimeType: 'image/heic', buffer: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(32)]) },
      { name: 'big.txt', mimeType: 'text/plain', buffer: Buffer.alloc(2000, 65) },
      { name: 'tool.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') },
    ]);
    await page.getByText(/HEIC photos cannot be read here/).waitFor({ timeout: 5_000 });
    check(await page.getByText(/HEIC photos cannot be read here/).isVisible(), `${label}: HEIC refused with a clear message`);
    check(await page.getByText(/big\.txt is 2 KB: the limit is 1000 B per file/).isVisible(), `${label}: over the size limit refused`);
    check(await page.getByText(/tool\.exe: this type cannot be attached/).isVisible(), `${label}: an unknown type refused`);
    check(seen.uploads.length === 0, `${label}: nothing was uploaded`);
    check(await page.getByRole('button', { name: 'Send' }).isDisabled(), `${label}: Send stays off with only refused files`);
    await context.close();
  }
}

// 3. Desktop: paste a screenshot and drop a file.
{
  const { context, page, seen } = await open({});
  await page.getByLabel('Message Ada').focus();
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'image.png', { type: 'image/png' }));
    document.querySelector('textarea[aria-label="Message Ada"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.getByText('image.png').waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(await page.getByText('image.png').isVisible(), 'desktop: a pasted screenshot becomes a chip');
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['a,b\n1,2\n'], 'leads.csv', { type: 'text/csv' }));
    const t = document.querySelector('textarea[aria-label="Message Ada"]');
    t.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    t.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.getByText('leads.csv').waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(await page.getByText('leads.csv').isVisible(), 'desktop: a dropped file becomes a chip');
  check(seen.uploads.map((x) => x.name).join(',') === 'image.png,leads.csv', `desktop: both uploaded (${seen.uploads.map((x) => x.name).join(',')})`);
  await context.close();
}

// 4. A member has no 📎 (files are the owner's only).
for (const device of [null, 'iPhone 13']) {
  const { context, page } = await open({ device, role: 'member' });
  check(!(await page.getByRole('button', { name: 'Attach files' }).count()), `member ${device ? 'phone' : 'desktop'}: no 📎 button`);
  await context.close();
}

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
