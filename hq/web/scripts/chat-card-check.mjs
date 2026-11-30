// Browser check for "Talk about a card in chat" (Alex 2026-11-30): the Decision card in a chat thread (title, agent,
// client, the Agreed line) with Approve / Request changes / Reject calling the existing decide / changes routes,
// members see no card, and Decisions shows "Agreed in chat" with a link to the chat. Desktop and iPhone 13.
// The real HQ bundle (built: `npm run build`, served by `vite preview`), every /hq/api call answered here
// (nothing reaches a server).
//   (cd hq/web && npm run build && npx vite preview --port 5183 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5183 node hq/web/scripts/chat-card-check.mjs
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

const REC = 'recRILEY000000001';
const AGREED = 'Add a 3-try retry with 30 s backoff on the Booked Meeting webhook only; leave the Reply sync alone.';
const agreed = { text: AGREED, at: '2026-11-30T14:00:00Z', agent: 'Riley', threadId: 1, versions: 2 };
const decision = (status = 'Waiting') => ({ id: REC, title: 'Riley: n8n Booked Meeting webhook fails', agent: 'Riley', client: 'Dulcy', pile: 'Fixes', status, isReply: false, canEdit: false,
  issue: 'The Booked Meeting webhook returned HTTP 500 three times today.', checked: 'Read the n8n executions', fix: 'Add a retry to the HTTP node', details: '', action: 'None', created: '2026-11-30T10:00:00Z', threadUrl: '', latestMessage: '', placeholders: [], feedback: [], agreed });

async function open({ device, role = 'owner', hash = '#/chat/Riley/1' }) {
  const context = await browser.newContext(device ? { ...devices[device] } : { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const seen = { decide: [], changes: [], cardReads: 0 };
  let status = 'Waiting';
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/hq/api', '');
    const ok = (body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: role === 'owner' ? 'Alex' : 'Josh', role } });
    if (p === '/chat/latest') return ok({ agent: 'Riley', threadId: 1 });
    if (p === '/chat/suggestions') return ok({ agent: 'Riley', date: '2026-11-30', questions: [] });
    if (p === '/chat/threads') return ok({ threads: [{ id: 1, agent: 'Riley', askedBy: 'user', parentId: null, title: 'That fix you sent', updated: '2026-11-30T14:00:00Z', opened: null, archived: false, mine: true, messages: 2 }] });
    if (p === '/chat/files/limits') return role === 'owner' ? ok({ maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: ['png', 'pdf'] }) : ok({ error: 'owner only' }, 403);
    if (p === '/chat/threads/1') {
      return ok({ thread: { id: 1, agent: 'Riley', askedBy: 'user', parentId: null, title: 'That fix you sent', archived: false, mine: true, children: [], messages: [
        { id: 1, role: 'user', author: 'Alex', text: 'About that fix you sent: only the booked meeting one, 3 retries. Yes go ahead, approve it.', sources: [], tools: [], created: '2026-11-30T14:00:00Z', files: [] },
        { id: 2, role: 'assistant', author: 'Riley', text: "Saved what we agreed. It's on the card below: tap **Approve** when you're happy (I can't approve it myself).\n\nSources: HQ agreed notes", sources: ['HQ agreed notes'], created: '2026-11-30T14:00:05Z', files: [],
          tools: [{ name: 'link_card', input: { card: REC }, note: 'linked', card: REC }, { name: 'set_agreed', input: { card: REC, text: AGREED }, note: 'agreed line saved', card: REC }, { name: 'show_card', input: { card: REC }, note: 'shown', card: REC }] },
      ] } });
    }
    if (p === `/chat/cards/${REC}`) {
      seen.cardReads++;
      if (role !== 'owner') return ok({ error: 'owner only' }, 403);
      return ok({ card: { id: REC, title: 'Riley: n8n Booked Meeting webhook fails', agent: 'Riley', client: 'Dulcy', pile: 'Fixes', status, pending: status === 'Waiting', action: 'None', isReply: false, issue: 'HTTP 500 three times', fix: 'Add a retry to the HTTP node' }, agreed, chats: [{ threadId: 1, agent: 'Riley' }] });
    }
    if (p === `/decisions/${REC}/changes` && req.method() === 'POST') { seen.changes.push(JSON.parse(req.postData() ?? '{}')); return ok({ ok: true, routed: 'task', note: 'Sent to Riley (HQ task #8). The card stays here until you approve or reject the revised version.', closed: false, feedback: { text: 'x', by: 'Alex', at: '2026-11-30T14:01:00Z', routed: 'task', note: '' } }); }
    if (p === `/decisions/${REC}` && req.method() === 'POST') {
      const b = JSON.parse(req.postData() ?? '{}'); seen.decide.push(b);
      status = b.verdict === 'approve' ? 'Approved' : 'Rejected';
      return ok({ ok: true, status, ...(b.verdict === 'approve' ? { task: { id: 7, agent: 'Riley', created: true, title: 'x' } } : {}) });
    }
    if (p === '/decisions') return ok({ piles: { Orchestrator: [], Campaigns: [], Replies: [], Fixes: [decision()], Sales: [], Money: [], Content: [] }, order: ['Orchestrator', 'Campaigns', 'Replies', 'Fixes', 'Sales', 'Money', 'Content'] });
    if (p === '/clients') return ok({ clients: [] });
    return ok({});
  });
  await page.addInitScript(() => {
    class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() { this.readyState = 2; } }
    window.EventSource = FakeES;
  });
  await page.goto(`${BASE}/hq/${hash}`);
  return { context, page, errors, seen };
}
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  // 1. The card in the chat: one widget (shown + agreed = one card), the Agreed line, three buttons; Approve = the decide route.
  {
    const { context, page, errors, seen } = await open({ device });
    const card = page.getByTestId('chat-card');
    await card.first().waitFor({ timeout: 10_000 });
    await wait(300);
    check(await card.count() === 1, `${label}: one card widget for the answer (shown + agreed on the same card)`);
    check(await card.getByText('Riley: n8n Booked Meeting webhook fails').isVisible(), `${label}: the card title`);
    check(await card.getByText('Riley · Dulcy').isVisible(), `${label}: agent and client`);
    check(await card.getByText(AGREED).isVisible() && await card.getByText(/Agreed in chat \(updated 1×\)/).isVisible(), `${label}: the Agreed line on the card`);
    for (const b of ['Reject', 'Changes', 'Approve']) check(await card.getByRole('button', { name: b, exact: true }).isVisible(), `${label}: ${b} button`);
    const box = await card.boundingBox();
    const vw = page.viewportSize().width;
    check(box && box.x >= 0 && box.x + box.width <= vw + 1, `${label}: the card fits the screen (${Math.round(box?.width ?? 0)}px of ${vw})`);
    check(await wide(page) <= 0, `${label}: no sideways scroll`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/chat-card-${label}.png`, fullPage: false });
    await card.getByRole('button', { name: 'Approve', exact: true }).click();
    await card.getByText(/Approved\. On Riley's list \(HQ task #7\) with the Agreed line as the instruction\./).waitFor({ timeout: 5_000 });
    check(JSON.stringify(seen.decide) === '[{"verdict":"approve"}]', `${label}: Approve calls POST /decisions/<id> {verdict: approve}`);
    await wait(300);
    check(await card.getByRole('button', { name: 'Approve', exact: true }).count() === 0, `${label}: no buttons once approved`);
    check(await card.getByText('Approved', { exact: true }).isVisible(), `${label}: the card says Approved`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/chat-card-${label}-approved.png`, fullPage: false });
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
  // 2. Request changes and Reject (with a second tap) from the chat card.
  {
    const { context, page, seen } = await open({ device });
    const card = page.getByTestId('chat-card');
    await card.first().waitFor({ timeout: 10_000 });
    await card.getByRole('button', { name: 'Changes', exact: true }).click();
    await card.getByLabel('What should Riley change?').fill('Raise the timeout to 60 s as well');
    await card.getByRole('button', { name: 'Send' }).click();
    await card.getByText(/Sent to Riley \(HQ task #8\)/).waitFor({ timeout: 5_000 });
    check(seen.changes[0]?.text === 'Raise the timeout to 60 s as well', `${label}: Request changes calls POST /decisions/<id>/changes with the notes`);
    check(seen.decide.length === 0, `${label}: Request changes does not approve`);
    await card.getByRole('button', { name: 'Reject', exact: true }).click();
    check(await card.getByText('Reject this card? Nothing is done.').isVisible() && seen.decide.length === 0, `${label}: Reject asks once more first`);
    await card.getByRole('button', { name: 'Reject', exact: true }).click();
    await card.getByText('Rejected. Nothing is done.').waitFor({ timeout: 5_000 });
    check(JSON.stringify(seen.decide) === '[{"verdict":"reject"}]', `${label}: Reject calls POST /decisions/<id> {verdict: reject}`);
    await context.close();
  }
  // 3. A member: no card widget, the card is never read.
  {
    const { context, page, seen } = await open({ device, role: 'member' });
    await page.getByText(/Saved what we agreed/).waitFor({ timeout: 10_000 });
    await wait(500);
    check(await page.getByTestId('chat-card').count() === 0 && seen.cardReads === 0, `${label}: a member sees no card in chat`);
    await context.close();
  }
  // 4. Decisions: "Agreed in chat" on the card with a link to the chat.
  {
    const { context, page, errors } = await open({ device, hash: `#/decisions/${REC}` });
    const line = page.getByTestId('agreed-line');
    await line.waitFor({ timeout: 10_000 });
    check(await line.getByText(AGREED).isVisible(), `${label}: Decisions shows the Agreed line`);
    check(await line.getByText(/On approve, Riley's next step gets this as the instruction\./).isVisible(), `${label}: it says what Approve does with it`);
    check(await wide(page) <= 0, `${label}: Decisions has no sideways scroll`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/decisions-agreed-${label}.png`, fullPage: true });
    await line.getByRole('button', { name: 'Open the chat' }).click();
    await page.waitForFunction(() => window.location.hash === '#/chat/Riley/1', null, { timeout: 5_000 }).catch(() => undefined);
    check(await page.evaluate(() => window.location.hash) === '#/chat/Riley/1', `${label}: "Open the chat" opens that chat`);
    check(!errors.length, `${label}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
}

await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
