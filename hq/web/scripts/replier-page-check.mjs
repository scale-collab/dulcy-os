// Browser check for the AI replier settings page (Alex 2026-11-30: "menus everywhere"; "replicate RevReply as close as
// possible"; Back went to Clients → the numbers). One page: client name on top, on/off, each reply type as
// Auto-send / Draft / Skip, voice, booking, knowledge, examples, Advanced collapsed. Josh (member) edits it; Back
// returns to the Inbox; the page never asks for the client page (money). Desktop and iPhone 13, deviceScaleFactor 1.
// 2026-12-01 (Alex: "make it match my Airtable setup exactly"): every Airtable Reply Agent section is on the page, the
// availability and booking controls sit with the calendar (not under Advanced), the five classifications.
//   (cd hq/web && npm run build && npx vite preview --port 5184 --strictPort) &
//   HQ_PREVIEW_URL=http://localhost:5184 SHOTS=/tmp/shots node hq/web/scripts/replier-page-check.mjs
import { createRequire } from 'node:module';

let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = process.env.HQ_PREVIEW_URL ?? 'http://localhost:5184';
const SHOTS = process.env.SHOTS ?? '';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const WS = 'recufZ2ANl0pGFtMv';
const TYPES = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection', 'Not Interested', 'Out of Office', 'Check Back Later', 'Referred', 'Wrong Person'];
const detail = (role) => ({
  client: { id: WS, name: 'Dulcy' }, found: true, rowId: 'recSET00000000001', workspaceRecordId: WS, workspaceName: 'Dulcy', lastUpdated: '2026-11-30T12:00:00Z',
  values: { enabled: true, handoff: 'Disabled', replyTypes: TYPES, defaultMode: 'Approval Required', oooMode: 'Approval Required', minConfidence: 90, maxAuto: 3, alwaysReview: TYPES, nudge: true,
    tone: 'Professional', length: 'Brief', firstName: 'Alex', lastName: 'Woung', companyName: 'Dulcy', companyUrl: 'https://dulcy.io', context: 'We build cold email campaigns for B2B service businesses.', followupInstructions: '',
    calendarLink: 'https://cal.com/dulcy/30', timezone: 'America/New_York', officeStart: '09:00', officeEnd: '17:00', noWeekends: true, noHolidays: true },
  extras: { categories: Object.fromEntries(TYPES.map((t) => [t, 'draft'])), templates: { Interested: 'Hi {{first_name}}, glad to hear it.' }, assets: [{ description: 'Case study', url: 'https://dulcy.io/case' }],
    calendar: { disableTimes: false, disableLinks: false, autoBookProspectLink: false, bookingOnBehalfName: '', bookingOnBehalfTitle: '', customFormat: true, day: 'Short', date: 'MM/DD', joiner: '@', ampm: 'Lowercase', timezoneStyle: 'Lowercase', omitZero: true },
    sameDay: { sameDayAlerts: true, alertOwner: 'Inbox manager' }, limits: { autoDeactivateGeneration: 0 },
    followups: { enabled: true, skipWeekends: true, skipHolidays: true, steps: [{ delay: 1, unit: 'days', calendar: false, slots: false, message: 'Answer the open question.' }] },
    notInterested: { mode: 'Dynamic AI', instructions: 'One friendly reply.', aggressiveness: 1, finalCourtesyNudge: false },
    copies: { ccEnabled: false, cc: [], ccScope: 'all', ccTypes: [], bccEnabled: false, bcc: [], bccScope: 'all', bccTypes: [], delegatedEnabled: true, disableDelegatedOOO: true },
    objective: { goal: 'Schedule a Meeting', customGoal: '', language: 'English' }, shareAssets: true },
  fixed: { roundRobin: false, newDelegatedEmail: true, ignoreCalendar: false, dnc: { enabled: false, source: '' }, alertOwnerResolved: 'Josh', requiredFields: [], planSaved: true },
  moreOptions: { day: ['Short', 'Full', 'None'], date: ['MM/DD', 'Month D', 'None'], joiner: ['@', 'at', '-'], ampm: ['Lowercase', 'Uppercase'], timezoneStyle: ['Lowercase', 'Uppercase', 'None'], goal: ['Schedule a Meeting', 'Other'], language: ['English', 'Spanish', 'French', 'German'], notInterestedMode: ['Dynamic AI', 'Template'], copyTypes: TYPES },
  classes: [{ name: 'Interested replies', intents: ['Interested', 'Info Request', 'Cost Objection', 'Process Objection'] }, { name: 'Meeting requests', intents: ['Meeting Request'] }, { name: 'Follow-up later', intents: ['Out of Office', 'Check Back Later'] }, { name: 'Soft no', intents: ['Not Interested', 'Wrong Person'] }, { name: 'Delegated', intents: ['Referred'] }],
  onboarding: { found: true, recordId: 'recONB0000000001', sections: [{ heading: 'What the company sells', rows: [{ q: 'What EXACTLY do you sell?', a: 'Cold email campaigns' }] }], text: 'WHAT THE COMPANY SELLS' },
  summaries: { routing: [], copies: 'No CC or BCC', plan: '3 follow-ups at 1, 2, 3 business days, then a close-the-loop note', templates: ['Interested'], assets: 1, goal: 'Schedule a Meeting', language: 'English',
    calendar: { provider: 'Not Connected', status: 'Not Connected', jsonStatus: 'not_connected', timesOff: true, linksOff: false, lastRequest: null, lastResult: null } },
  canEdit: true, notes: [], mode: { mode: 'approval', label: 'Approval', found: true, why: 'Every draft waits for Josh or Alex. Send sends it; nothing goes out by itself.', lines: [] }, check: [],
  options: { handoff: ['Disabled', 'After First Agent Reply', 'All Replies'], defaultMode: ['Approval Required', 'Auto High Confidence', 'Autopilot'], oooMode: ['Approval Required', 'Auto Send'], tone: ['Laid Back', 'Professional', 'Direct', 'Warm'], length: ['Very Brief', 'Brief', 'Standard'], replyTypes: TYPES },
  history: [], invite: { ready: false, why: role === 'owner' ? 'Needs CALENDAR_ADMIN_TOKEN on the server' : 'Only the owner can ask for a calendar link', provider: 'google', email: '' },
});

async function open(device, role) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; const seen = { saves: [], clientReads: 0 };
  page.on('pageerror', (e) => errors.push(e.message));
  await context.route('**/hq/api/**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/hq/api', '');
    const ok = (body, code = 200) => route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: role === 'owner' ? 'alex@dulcy.io' : 'josh@dulcy.io', name: role === 'owner' ? 'Alex' : 'Josh', role } });
    if (p === `/clients/${WS}/replier` && req.method() === 'POST') { seen.saves.push(JSON.parse(req.postData() ?? '{}')); return ok({ ok: true, changes: [{ field: 'Reply type: Interested', from: 'Draft for approval', to: 'Auto-send' }] }); }
    if (p === `/clients/${WS}/replier`) return ok(detail(role));
    if (p === `/clients/${WS}`) { seen.clientReads++; return ok({ error: 'not in this check' }, 404); }
    if (p === '/inbox') return ok({ tab: 'all', nodraft: false, when: 'today', client: '', rows: [], total: 0, page: 1, pages: 1, counts: { needs: 0, approve: 0, nodraft: 0, waiting: 0, booked: 0, handed: 0, clientHandles: 0, followups: 0, all: 0 }, replierClients: [{ key: 'dulcy', name: 'Dulcy', wsRec: WS }], readAt: '2026-11-30T17:00:00Z' });
    if (p === '/inbox/queue') return ok({ client: '', items: [], noDraft: [], sending: 0, byPriority: { 1: 0, 2: 0, 3: 0, 4: 0 }, caughtUp: true, clients: [{ key: 'dulcy', name: 'Dulcy', wsRec: WS }], unsorted: 0, truncated: false, readAt: '2026-11-30T17:00:00Z' });
    if (p === '/push/settings') return ok({ settings: {}, desktopReplies: false, devices: [], limits: { perMinute: 1, perDay: 60, groupMinutes: 3 }, role });
    return ok({});
  });
  await page.addInitScript(() => { class FakeES extends EventTarget { constructor() { super(); this.readyState = 1; } close() { this.readyState = 2; } } window.EventSource = FakeES; });
  return { context, page, errors, seen };
}
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const device of [null, 'iPhone 13']) {
  const label = device ? 'phone' : 'desktop';
  for (const role of ['member', 'owner']) {
    const { context, page, errors, seen } = await open(device, role);
    // Came from the Inbox: the link remembers it.
    // As the Inbox link leaves it (openReplier): the page it came from is remembered for Back.
    await page.addInitScript(() => { try { if (!sessionStorage.getItem('hq.replierBack')) sessionStorage.setItem('hq.replierBack', 'inbox/all'); } catch { /* none */ } });
    await page.goto(`${BASE}/hq/#/clients/${WS}/replier`);
    await page.getByTestId('replier-client').waitFor({ timeout: 10_000 });
    check((await page.getByTestId('replier-client').innerText()) === 'Dulcy', `${label}/${role}: the client name on top`);
    check(await page.getByTestId('reply-class').count() === 5, `${label}/${role}: the five Airtable classifications`);
    const secs = await page.locator('[data-section]').evaluateAll((els) => els.map((e) => e.getAttribute('data-section')));
    const want = ['overview', 'handoff', 'reply-controls', 'same-day', 'limits', 'company', 'calendar', 'followups', 'response-style', 'copies', 'knowledge', 'approved-links', 'examples'];
    check(want.every((w) => secs.includes(w)), `${label}/${role}: every Airtable section (${secs.join(', ')})`);
    for (const [id, text] of [['booking-controls', 'Disable suggested meeting times'], ['booking-controls', 'Disable booking links'], ['booking-controls', "Auto-book from the prospect's calendar link"], ['booking-controls', 'Book on behalf of'], ['booking-controls', 'Designation / role'], ['time-format', 'Meeting time and date format'], ['followup-steps', 'Allow two verified slots'], ['not-interested', 'Not interested response'], ['onboarding-source', 'From the onboarding form']]) {
      check((await page.getByTestId(id).innerText()).toLowerCase().includes(text.toLowerCase()), `${label}/${role}: ${text}`);
    }
    check(await page.getByTestId('booking-controls').evaluate((e) => !e.closest('[data-testid="advanced"]') && !!e.closest('div.space-y-4')?.querySelector('[data-section="calendar"]')), `${label}/${role}: booking controls sit with the calendar, not under Advanced`);
    check((await page.getByTestId('time-format').innerText()).includes('Mon, 10/12 @ 1pm edt'), `${label}/${role}: meeting time preview as in Airtable`);
    for (const t of ['Same-day call instructions', 'Notify the inbox manager about urgent call requests', 'Stop generating after N agent replies', 'CC, BCC and delegated replies', 'Respond to delegated emails', 'Enable Auto CC', 'Enable Auto BCC']) check((await page.locator('body').innerText()).includes(t), `${label}/${role}: ${t}`);
    check(!(await page.getByTestId('advanced').evaluate((d) => d.open)), `${label}/${role}: Advanced starts collapsed`);
    check(seen.clientReads === 0, `${label}/${role}: the page never reads the client page (no money fetched)`);
    const body = await page.locator('body').innerText();
    check(!/\$\d|LTV|revenue|invoice|profit|fee\b/i.test(body), `${label}/${role}: no money on the page`);
    // Josh edits: one tap on Auto-send for Interested, then Save.
    const row = page.getByTestId('reply-types').getByRole('radiogroup', { name: 'Interested replies: what Echo does' });
    await row.getByRole('radio').first().click();
    await page.getByRole('button', { name: 'Save' }).click();
    await wait(400);
    check(seen.saves.length === 1 && seen.saves[0].extras?.categories?.Interested === 'auto', `${label}/${role}: Save sends the choice (${JSON.stringify(seen.saves[0] ?? {})})`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/replier-${role}-${label}.png`, fullPage: true });
    check(await wide(page) <= 0, `${label}/${role}: no sideways scroll`);
    // Back returns to the Inbox (not Clients → the numbers).
    await page.getByRole('button', { name: /Inbox/ }).first().click();
    await wait(400);
    check(/^#\/inbox/.test(await page.evaluate(() => window.location.hash)), `${label}/${role}: Back goes to the Inbox (${await page.evaluate(() => window.location.hash)})`);
    errors.splice(0, errors.length, ...errors.filter((e) => !/reading '(length|map|filter)'/.test(e))); // the Inbox itself is not mocked in full here
    check(!errors.length, `${label}/${role}: no page errors ${errors.join(' | ')}`);
    await context.close();
  }
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
