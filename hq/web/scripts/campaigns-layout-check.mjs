// Browser check (2026-12-05, Alex: "too long on mobile" / "live and in progress"): the Campaigns list on an iPhone 13
// and a desktop. Tabs (All · Live · In progress · Needs action · Past), "Live" first, then "In progress" with its
// stages and "Being made: list and copy" last; plan cards short (Show details opens the brief); no "plan #".
//   (cd hq/web && npm run build && npx vite preview --port 5193 --strictPort) &
//   HQ_PREVIEW_URL=http://127.0.0.1:5193 node hq/web/scripts/campaigns-layout-check.mjs [out-dir]
import { createRequire } from 'node:module';
import fs from 'node:fs';
let pw;
try { pw = await import('playwright'); } catch { pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'); }
const { chromium, devices } = pw;
const BASE = `${process.env.HQ_PREVIEW_URL ?? 'http://127.0.0.1:5193'}/hq`;
const OUT = process.argv[2] ?? 'shots';
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const kpi = { replies: { count: 3, rate: 0.4, rating: 'Bad' }, bounces: { count: 2, rate: 0.3, rating: 'Good' }, interested: { count: 0, rate: 0, rating: 'Bad' }, meetings: { count: 0, rate: null, rating: null }, perPositive: null, perMeeting: null };
const row = (id, name, status, stage, group, section) => ({ id, name, client: 'The Marketing Cartel', clientKey: 'cartel', clientRec: 'recW', clientActive: true, status, stage, group, old: false,
  progress: 0.2, sent: 737, replies: 3, interested: 0, booked: 0, bounce: 0.3, contacted: 737, totalLeads: 3000, flag: null, planned: false,
  steps: ['list', 'copy', 'review', 'launch', 'live', 'sixty', 'next'].map((k, i) => ({ key: k, label: k, state: i < 3 ? 'done' : i === 3 ? 'now' : 'todo', note: '' })),
  now: { key: 'launch', label: 'Launch', note: 'Build Ready', state: 'now' }, lastChange: new Date().toISOString(), needs: [], owner: 'Atlas', listIds: [],
  approach: '', strategy: '', launchDate: '', accounts: 29, sending: null, section, test: false, kpi, bounced: 2, phase: group === 'live' ? 'live' : 'building', phaseLabel: group === 'live' ? 'Live' : 'Building', launchBy: { date: null, now: false, unknown: '', basis: '' } });
const ROWS = [
  row('recC00000000000001', '[The Marketing Cartel] Vocational & Career Schools, $2M+ Revenue, USA, DiscoLike (Offer Validation)', 'Active', 'Live', 'live', 'live'),
  row('recC00000000000002', '[The Marketing Cartel] Hair Salons + Restoration + Transplant, USA (Offer Validation) - Generic Emails', 'Uploaded', 'Build Ready', 'building', 'build'),
  row('recC00000000000003', '[The Marketing Cartel] US Luxury Residential Rehab, Private-Pay - DiscoLike (Free Month)', 'Waiting for Approval', 'Client Review', 'building', 'review'),
];
const SECTIONS = [['live', 'Live'], ['launch', 'Launch ready'], ['build', 'Approved: spintax and build'], ['review', 'Client review'], ['internal', 'Internal review'], ['draft', 'Strategy draft'], ['none', 'No stage set']].map(([key, label]) => ({ key, label }));
const LIST = { rows: ROWS, sections: SECTIONS, past: [], counts: { action: 0, live: 1, building: 2, past: 0 }, client: '', clients: [{ key: 'cartel', name: 'The Marketing Cartel', count: 3, action: 0 }], notes: [],
  channels: [{ key: 'email', label: 'Email', live: true, reason: '' }], limits: { watch: 2.5, pause: 4, next: 60, stuckDays: 3, oldDays: 30, lowShare: 0.6, minSentToJudge: 500 }, agencyPerInterested: 720, agencyPerMeeting: 3600, readAt: new Date().toISOString(), phases: [] };
const BRIEF = 'HAIR RESTORATION clinics (private-pay medical: hair transplant / PRP / restoration clinics, plus salons that sell hair restoration). US. Why: Hair Salons + Restoration Generic was Cartel\'s second-best result (3,052 sent / 48 replies / 5 interested). '.repeat(3);
const PLAN = { id: 36, client: 'The Marketing Cartel', clientKey: 'cartel', state: 'copy_rejected', label: 'Copy rejected: waiting for notes', campaignName: '[The Marketing Cartel] US Hair Restoration & Transplant Clinics - Direct Only, No Custom Mail Servers - DiscoLike Lookalikes (Free Month: Consult Bookings vs Search Outline)',
  campaignRec: 'recC00000000000009', leadListRec: 'recL00000000000009', error: '', copyState: 'ready', copyRound: 3, created: new Date().toISOString(), updated: new Date().toISOString(), ended: true, waiting: '', decisionRec: '',
  move: '', why: '', thesis: 'x', questions: ['Is the free month OK for clinics?'], summary: 'Atlas take: target restoration clinics.\n\nThe yeses came from hair replacement businesses.', full: 'full', brief: BRIEF,
  actions: [{ key: 'rewrite', label: 'Rewrite copy with notes', what: 'Scribe rewrites the copy with your notes', why: '', enabled: true, spends: '2 AI calls (draft + review)', tone: 'primary', notes: true }] };
const PLAN2 = { ...PLAN, id: 40, state: 'contacts', label: 'Finding the contacts', campaignName: '[The Marketing Cartel] US Med Spas - DiscoLike Lookalikes', ended: false, questions: [], brief: '', actions: [] };
const PLANS = { plans: [PLAN, PLAN2], atlasOn: true, planDryRun: false, canAct: true, readAt: new Date().toISOString() };

async function open(device) {
  const context = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (e) => { errors.push(e.message); console.log('pageerror', e.message); });
  await context.route('**/hq/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname.replace('/hq/api', '');
    const ok = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => undefined);
    if (p === '/me') return ok({ user: { email: 'alex@dulcy.io', name: 'Alex', role: 'owner' } });
    if (p === '/campaigns') return ok(LIST);
    if (p === '/campaigns/plans') return ok(PLANS);
    // Everything else (sending box, chat, presence…) is not part of this check: a plain 404.
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not in this check"}' }).catch(() => undefined);
  });
  return { page, errors, context };
}
for (const [label, device] of [['iphone', 'iPhone 13'], ['desktop', null]]) {
  const { page, errors, context } = await open(device);
  await page.goto(`${BASE}/#/campaigns/all`);
  await page.getByText('In progress', { exact: false }).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${label}-campaigns.png`, fullPage: true });
  const text = await page.locator('main').innerText().catch(() => page.locator('body').innerText());
  check(!/plan #\d/.test(text), `${label}: no "plan #" anywhere`);
  for (const t of ['All', 'Live', 'In progress', 'Needs action', 'Past']) check(await page.getByRole('tab', { name: new RegExp(`^${t}`) }).count() > 0, `${label}: tab "${t}"`);
  const iLive = text.indexOf('\nLive'), iProg = text.lastIndexOf('In progress'), iYou = text.indexOf('Waiting on you: list and copy'), iMade = text.indexOf('Being made: list and copy');
  check(iLive >= 0 && iProg > iLive && iYou > iProg && iMade > iYou, `${label}: Live, In progress, "Waiting on you" first, "Being made" last (${iLive}, ${iProg}, ${iYou}, ${iMade})`);
  check(text.indexOf('Hair Restoration') > iYou && text.indexOf('Hair Restoration') < iMade, `${label}: the copy ❌ card is under "Waiting on you"`);
  check(!text.includes('Your brief:'), `${label}: the plan card is short (brief hidden)`);
  await page.getByRole('button', { name: 'Show details' }).first().click();
  check((await page.locator('body').innerText()).includes('Your brief:'), `${label}: Show details opens the brief`);
  await page.screenshot({ path: `${OUT}/${label}-details.png`, fullPage: true });
  check(await page.getByRole('button', { name: /Rewrite copy with notes/ }).count() > 0, `${label}: the rewrite button is on the copy ❌ card`);
  const shown = await page.locator('body').innerText();
  check(!/\bSpends\b|^Free$/m.test(shown), `${label}: no "Free" / "Spends" under buttons (Alex 2026-12-05)`);
  // Search keeps the matching plan (2026-12-05: searching hid the Rewrite card).
  await page.getByPlaceholder('Search campaigns').fill('hair restoration'); await page.waitForTimeout(300);
  check(await page.getByRole('button', { name: /Rewrite copy with notes/ }).count() > 0, `${label}: search "hair restoration" still shows the rewrite card`);
  await page.getByPlaceholder('Search campaigns').fill(''); await page.waitForTimeout(200);
  await page.getByRole('tab', { name: /^Needs action/ }).click(); await page.waitForTimeout(300);
  const act = await page.locator('body').innerText();
  check(act.includes('Waiting on you: list and copy') && !act.includes('Med Spas'), `${label}: Needs action shows the copy ❌ card, not the plan that waits on nothing`);
  await page.screenshot({ path: `${OUT}/${label}-action.png`, fullPage: true });
  await page.getByRole('tab', { name: /^Live/ }).click(); await page.waitForTimeout(300);
  const live = await page.locator('body').innerText();
  check(!live.includes('Being made') && !live.includes('Waiting on you') && live.includes('Vocational'), `${label}: Live tab = live campaigns only`);
  check(errors.length === 0, `${label}: no page errors ${errors.join(' | ')}`);
  await context.close();
}
await browser.close();
process.exit(failed ? 1 : 0);
