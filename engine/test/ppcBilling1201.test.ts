// 2026-12-01 (Alex): Ledger bills pay-per-qualified-call clients in the engine (replaces the n8n DulcyPPCInvoice01).
// Cadence from the agreement; each meeting billed once ever; no-shows never; "can't afford" stays billable; Cole's
// verdict decides an "unqualified" call with a recording; no link → billed with the reason; Commas vs Wise card text;
// nothing sent or charged without Alex's ✅ (and ledger.ppc_send live); UNKNOWN rate / contacts → nothing sent; a
// retainer client is never billed per call. Fakes only: an in-memory record store, a fake Xero, a fake mailer, a fake
// Cole. No live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import * as P from '../src/agents/ppcBilling.js';
import { coleReviewer, quoteFound, fathomKey, UNQUALIFIED_RULE, type CallReview, type CallReviewer } from '../src/agents/ppcReview.js';
import { EMAILS } from '../src/agents/emailsFields.js';
import { CALL_FEEDBACK_T, FEEDBACK_FIELDS as FB } from '../src/hq/callFeedback.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { HOLD_ACTIONS } from '../src/hq/autoApprove.js';
import { STAGES } from '../src/stages/index.js';
import { memAirtable, type Tables } from './fakes/airtableMem.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const NOW = new Date('2026-12-01T15:00:00Z'); // Tue 10:00 New York
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, fathomApiKey: undefined, ppcBillingOn: true, ...over };
}

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('DELETE FROM ppc_billed_calls'); await db.query('DELETE FROM ppc_runs'); await db.query('DELETE FROM ppc_call_reviews');
});

// ---------- fixtures ----------
const SCROLL = 'recScrollStop0001'; const RETAINER = 'recRetainerCo0001'; const CARTEL = 'recMarketCartel01';
const W = P.WSF;
function wsRow(o: Partial<Record<keyof typeof P.WSF, unknown>>): Record<string, unknown> {
  const r: Record<string, unknown> = { 'Billing Terms Source': 'x' }; // by name too, for the store's formula matcher
  for (const [k, v] of Object.entries(o)) r[(W as any)[k]] = v;
  return r;
}
const scrollWs = (over: Partial<Record<keyof typeof P.WSF, unknown>> = {}) => wsRow({
  name: 'GLOBALMEDIAGROUP LTD', status: 'Active', wsId: 42, agreementType: ['Pay Per Qualified Call'], eligible: 1, rate: 280, currency: 'USD',
  terms: 'Alexander confirmed $280 USD per qualified call; monthly on day 30 at 17:00 America/New_York, February on the last day; PPC due within 7 days.',
  cadence: 'Monthly', monthDay: 30, shortMonth: 'Last Day', time: '17:00', tz: 'America/New_York', dueDays: 7, xeroContact: 'xero-contact-scroll',
  routeNotes: 'Prepare the Xero invoice, then send To james@scrollstop.example and Cc jordan@scrollstop.example plus tina@scrollstop.example. Record evidence.',
  ...over,
});
const email = (o: { lead: string; email: string; company: string; day?: string; booked?: string; ws?: number; client?: string; feedback?: string[] }) => ({
  [P.MF.lead]: o.lead, [P.MF.email]: o.email, [P.MF.company]: o.company, ...(o.day ? { [P.MF.callDay]: o.day } : {}), ...(o.booked ? { [P.MF.bookedAt]: o.booked } : {}),
  [P.MF.bison]: String(o.ws ?? 42), [P.MF.clients]: [o.client ?? SCROLL], ...(o.feedback ? { [P.MF.feedback]: o.feedback } : {}), [P.MF.stage]: 'Booked Meeting',
});
const fb = (status: string, o: { notes?: string; link?: string; newDate?: string } = {}) => ({ [FB.status]: status, [FB.notes]: o.notes ?? '', [FB.link]: o.link ?? '', [FB.newDate]: o.newDate ?? '', [FB.clientsCreated]: '2026-11-20T10:00:00.000Z' });

function store(extraEmails: Record<string, Record<string, unknown>> = {}, extraFb: Record<string, Record<string, unknown>> = {}): ReturnType<typeof memAirtable> {
  const t: Tables = {
    [P.WS_T]: { [SCROLL]: scrollWs() },
    [EMAILS]: {
      recMeetQualified1: email({ lead: 'Georgiana Dearing', email: 'g@melnor.example', company: 'Melnor', day: '2026-11-04' }),
      recMeetNoShow0001: email({ lead: 'Nina Noshow', email: 'nina@brand.example', company: 'Brand Co', day: '2026-11-10', feedback: ['recFbNoShow00001'] }),
      recMeetAfford0001: email({ lead: 'Carl Cash', email: 'carl@tech.example', company: 'TechCo', day: '2026-11-12', feedback: ['recFbAfford00001'] }),
      recMeetOld0000001: email({ lead: 'Olga Old', email: 'olga@old.example', company: 'OldCo', day: '2026-10-20' }), // previous period
      ...extraEmails,
    },
    [CALL_FEEDBACK_T]: {
      recFbNoShow00001: fb('No Show'),
      recFbAfford00001: fb('Unqualified', { notes: "They can't afford it this quarter" }),
      ...extraFb,
    },
    [P.COVERAGE_T]: {},
    [DECISIONS]: {}, [P.CLIENT_INVOICES_T]: {},
  };
  return memAirtable(t);
}

function fakeXero(over: Partial<P.PpcXero> = {}) {
  const calls: string[] = [];
  let status = 'DRAFT'; let total = 0;
  const x: P.PpcXero = {
    async contactsByName(n) { calls.push(`contacts ${n}`); return [{ id: 'xero-contact-found', name: n }]; },
    async lastInvoiceStyle() { calls.push('style'); return { accountCode: '200', lineAmountTypes: 'NoTax' }; },
    async createDraft(inv, key) { calls.push(`draft ${key}`); total = (inv.LineItems as any[]).reduce((a, l) => a + l.UnitAmount * l.Quantity, 0); return { id: 'inv-1', number: 'INV-0101', total }; },
    async invoice(id) { calls.push(`read ${id}`); return { id, number: 'INV-0101', status, total, amountDue: total, currency: 'USD' }; },
    async approve(id) { calls.push(`approve ${id}`); status = 'AUTHORISED'; },
    async onlineUrl() { calls.push('url'); return 'https://in.xero.example/abc'; },
    async markSent(id) { calls.push(`sent ${id}`); },
    async paymentAccount() { calls.push('account'); return { code: '090', name: 'Fanbasis Holding' }; },
    async pay(id, amount) { calls.push(`pay ${id} ${amount}`); return 'pay-1'; },
    ...over,
  };
  return { x, calls };
}
const fakeMail = (connected = true) => { const sent: any[] = []; return { sent, m: { async from() { return connected ? 'alex@dulcy.example' : null; }, async send(e: any) { sent.push(e); return { id: 'g1' }; } } as P.Mailer }; };
const reviewer = (r: CallReview): CallReviewer & { asked: number } => { const o = { asked: 0, async review() { o.asked++; return r; } }; return o; };
const NOV: P.Period = { start: '2026-10-31', end: '2026-11-30', label: 'November 2026' };
const scroll = () => P.toClient({ id: SCROLL, fields: scrollWs() });

// ---------- cadence ----------
test('cadence: from the agreement fields, else the terms text; UNKNOWN when unreadable (never guessed)', () => {
  assert.deepEqual(P.cadenceOf(scroll()).cadence, { kind: 'monthly', day: 30, lastDay: true });
  const weekly = P.toClient({ id: CARTEL, fields: wsRow({ name: 'The Marketing Cartel', status: 'Active', cadence: 'Weekly Friday' }) });
  assert.deepEqual(P.cadenceOf(weekly).cadence, { kind: 'weekly' });
  const textOnly = P.toClient({ id: 'recX', fields: wsRow({ name: 'X', terms: '$175 USD per qualified call; weekly Friday 17:00 America/New_York; PPC due within 7 days.' }) });
  assert.deepEqual(P.cadenceOf(textOnly).cadence, { kind: 'weekly' });
  const monthText = P.toClient({ id: 'recY', fields: wsRow({ name: 'Y', terms: '$280 per call; monthly on day 30 at 17:00, February on the last day' }) });
  assert.deepEqual(P.cadenceOf(monthText).cadence, { kind: 'monthly', day: 30, lastDay: true });
  const none = P.toClient({ id: 'recZ', fields: wsRow({ name: 'Z', terms: 'per qualified call' }) });
  assert.equal(P.cadenceOf(none).cadence.kind, 'unknown');
  assert.match(P.cadenceOf(none).source, /UNKNOWN/);
  // Scroll Stop: monthly on the 30th (last day when there is no 30th).
  assert.deepEqual(P.monthPeriod(30, 2026, 11), { start: '2026-10-31', end: '2026-11-30', label: 'November 2026' });
  assert.deepEqual(P.monthPeriod(30, 2027, 2), { start: '2027-01-31', end: '2027-02-28', label: 'February 2027' });
  assert.deepEqual(P.monthPeriod(30, 2027, 3), { start: '2027-03-01', end: '2027-03-30', label: 'March 2027' });
  // Weekly: Saturday..Friday.
  assert.deepEqual(P.weekPeriod('2026-11-25'), { start: '2026-11-21', end: '2026-11-27', label: 'week ending Fri Nov 27' });
  // The last closed period: the billing day counts from 17:00 in the client's time zone.
  assert.equal(P.lastClosed({ kind: 'monthly', day: 30, lastDay: true }, NOW)?.end, '2026-11-30');
  assert.equal(P.lastClosed({ kind: 'monthly', day: 30, lastDay: true }, new Date('2026-11-30T21:00:00Z'))?.end, '2026-10-30'); // 16:00 NY
  assert.equal(P.lastClosed({ kind: 'monthly', day: 30, lastDay: true }, new Date('2026-11-30T22:30:00Z'))?.end, '2026-11-30'); // 17:30 NY
  assert.equal(P.lastClosed({ kind: 'weekly' }, new Date('2026-11-27T21:00:00Z'))?.end, '2026-11-20');
  assert.equal(P.lastClosed({ kind: 'weekly' }, new Date('2026-11-27T22:30:00Z'))?.end, '2026-11-27');
  assert.equal(P.lastClosed({ kind: 'unknown' }, NOW), null);
  assert.deepEqual(P.namedPeriod({ kind: 'monthly', day: 30, lastDay: true }, { period: '2026-11' }), NOV);
  assert.match((P.namedPeriod({ kind: 'weekly' }, { period: '2026-11' }) as any).error, /--week/);
});

// ---------- who is billed per call ----------
test('only a Pay Per Qualified Call agreement is billed per call: retainer, none, mixed and inactive are not', () => {
  assert.equal(P.engagementOf(scroll()).kind, 'ppc');
  const ret = P.toClient({ id: RETAINER, fields: wsRow({ name: 'Retainer Co', status: 'Active', agreementType: ['Monthly Investment'], eligible: 0, rate: 250, currency: 'USD', cadence: 'Weekly Friday' }) });
  assert.equal(P.engagementOf(ret).kind, 'retainer');
  assert.match(P.engagementOf(ret).why, /never billed per call/);
  const noneLinked = P.toClient({ id: 'recNone', fields: wsRow({ name: 'No Agreement', status: 'Active', eligible: 0, rate: 280, currency: 'USD' }) });
  assert.equal(P.engagementOf(noneLinked).kind, 'none');
  assert.match(P.engagementOf(noneLinked).why, /UNKNOWN/);
  const mixed = P.toClient({ id: 'recMix', fields: wsRow({ name: 'Mixed', status: 'Active', agreementType: ['Pay Per Qualified Call', 'Monthly Investment'], eligible: 0 }) });
  assert.equal(P.engagementOf(mixed).kind, 'mixed');
  const inactive = P.toClient({ id: 'recOff', fields: wsRow({ name: 'Lead Flo', status: 'Inactive', agreementType: ['Pay Per Qualified Call'], eligible: 1 }) });
  assert.equal(P.engagementOf(inactive).kind, 'none');
  // The lookup as the record API sends it (linked record → values) is read too.
  const lookup = P.toClient({ id: 'recL', fields: { [W.name]: 'L', [W.status]: 'Active', [W.agreementType]: { linkedRecordIds: ['recA'], valuesByLinkedRecordId: { recA: [{ name: 'Pay Per Qualified Call' }] } } } });
  assert.equal(P.engagementOf(lookup).kind, 'ppc');
});

test('a retainer client with booked calls gets nothing: no run, no draft, no card (read from the agreement every run)', { skip }, async () => {
  const at = store({ recRetainerMeet01: email({ lead: 'Rita', email: 'rita@x.example', company: 'R Co', day: '2026-11-27', ws: 77, client: RETAINER }) });
  at.tables[P.WS_T][RETAINER] = wsRow({ name: 'Retainer Co', status: 'Active', wsId: 77, agreementType: ['Monthly Investment'], eligible: 0, rate: 250, currency: 'USD', cadence: 'Weekly Friday', time: '17:00' });
  const queued: string[] = [];
  const n = await P.ppcBillingWatch(db, cfg(), at as any, new Date('2026-11-28T15:00:00Z'), async (x) => { queued.push(x.clientRec); });
  assert.equal(queued.includes(RETAINER), false);
  assert.equal(n, queued.length);
  // The same client switching to pay per call is picked up on the next run (nothing hard-coded).
  at.tables[P.WS_T][RETAINER][W.agreementType] = ['Pay Per Qualified Call'];
  const queued2: string[] = [];
  await P.ppcBillingWatch(db, cfg(), at as any, new Date('2026-11-28T15:00:00Z'), async (x) => { queued2.push(x.clientRec); });
  assert.equal(queued2.includes(RETAINER), true);
  // PPC_BILLING off: nothing at all.
  assert.equal(await P.ppcBillingWatch(db, cfg({ ppcBillingOn: false }), at as any, new Date('2026-11-28T15:00:00Z'), async () => { throw new Error('no'); }), 0);
  assert.equal(Object.keys(at.tables[DECISIONS]).length, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM ppc_runs')).rows[0].n, 0);
});

// ---------- the calls ----------
test('no-show is never billed; "can\'t afford" with no link stays billable and the card says why; other periods are left out', { skip }, async () => {
  const at = store();
  const plan = await P.planRun({ db, cfg: cfg(), at: at as any, xero: fakeXero().x, reviewer: null, now: NOW }, scroll(), NOV);
  const v = plan.view;
  assert.deepEqual(v.billed.map((j) => j.call.emailRec), ['recMeetQualified1', 'recMeetAfford0001']);
  assert.deepEqual(v.excluded.map((j) => [j.call.emailRec, j.excluded]), [['recMeetNoShow0001', 'no_show']]);
  assert.equal(v.total, 560);
  const afford = v.billed.find((j) => j.call.emailRec === 'recMeetAfford0001')!;
  assert.match(afford.why, /no recording link: billed\. They can send the recording to dispute it/);
  assert.match(afford.why, /isn't an ICP miss/);
  const card = P.cardFields(v);
  assert.match(String(card[DF.issue]), /2 billable calls in November 2026 \(Oct 31 to Nov 30\) at \$280 = \$560\. 1 call not billed \(1 no-show\)/);
  assert.match(String(card[DF.checked]), /Nina Noshow, Brand Co: no-show: never billed/);
  assert.doesNotMatch(JSON.stringify(card), /Airtable/);
  assert.equal(P.notIcpReason('didn\'t close, not ready now'), 'didn\'t close');
  assert.equal(P.notIcpReason('wrong industry, a 3-person shop'), '');
});

test('Cole\'s verdict decides an "unqualified" call with a recording; can\'t open it → billed by default and flagged', { skip }, async () => {
  const link = 'https://fathom.video/share/abc123';
  const emails = { recMeetDisputed01: email({ lead: 'Dora Dispute', email: 'dora@small.example', company: 'Tiny Shop', day: '2026-11-18', feedback: ['recFbDisputed001'] }) };
  const fbs = { recFbDisputed001: fb('Unqualified', { notes: 'Way too small, $1M revenue', link }) };
  const run = async (r: CallReview) => { const rv = reviewer(r); const p = await P.planRun({ db, cfg: cfg(), at: store(emails, fbs) as any, xero: fakeXero().x, reviewer: rv, now: NOW }, scroll(), NOV); return { v: p.view, asked: rv.asked }; };
  const no = await run({ verdict: 'Unqualified', reason: 'About $1.3M revenue, under their $10M floor.', quote: 'we do about one point three million a year' });
  assert.equal(no.asked, 1);
  const d = no.v.excluded.find((j) => j.call.emailRec === 'recMeetDisputed01')!;
  assert.equal(d.excluded, 'unqualified');
  assert.match(d.why, /Cole reviewed the recording: unqualified\. About \$1\.3M revenue.*"we do about one point three million a year"/);
  const yes = await run({ verdict: 'Qualified', reason: 'A $40M beauty brand; they just did not buy.', quote: 'we are not ready to spend this quarter' });
  assert.ok(yes.v.billed.some((j) => j.call.emailRec === 'recMeetDisputed01' && /fits their ICP, so billable/.test(j.why)));
  const cant = await run({ verdict: 'Unreadable', reason: 'the recording is not in Dulcy\'s Fathom', quote: '' });
  assert.ok(cant.v.billed.some((j) => j.call.emailRec === 'recMeetDisputed01' && /billed by default/.test(j.why)));
  assert.ok(cant.v.flags.some((f) => /Cole couldn't review the recording for Dora Dispute/.test(f)));
  assert.match(String(P.cardFields(cant.v)[DF.checked]), /Check:\n• Cole couldn't review/);
});

test('Cole\'s reviewer: the ICP rule is in his brief, his quote must be in the transcript, a decisive verdict is kept once', { skip }, async () => {
  const transcript = '[00:10] Prospect: We are a $40M beauty brand.\n[00:40] Prospect: honestly we cannot afford this right now';
  let judged = 0; let sawRule = false;
  const r = coleReviewer(db, cfg({ ppcMaxReviews: 5 }), {
    transcript: async () => ({ text: transcript }),
    judge: async (system) => { judged++; sawRule = system.join(' ').includes(UNQUALIFIED_RULE); return { verdict: 'Qualified', reason: 'Fits: $40M beauty brand.', quote: 'We are a $40M beauty brand' }; },
    icp: () => 'Consumer brands, $10M+ revenue',
  });
  const x = { client: { name: 'Scroll Stop', wsId: 42 }, call: { emailRec: 'recMeetDisputed01', lead: 'Dora', email: 'd@x', company: 'X', day: '2026-11-18', notes: "can't afford" }, link: 'https://fathom.video/share/abc' };
  assert.equal((await r.review(x)).verdict, 'Qualified');
  assert.ok(sawRule);
  const again = await r.review(x);
  assert.equal(again.cached, true); assert.equal(judged, 1);
  // A made-up quote does not count.
  const liar = coleReviewer(db, cfg(), { transcript: async () => ({ text: transcript }), judge: async () => ({ verdict: 'Unqualified', reason: 'small', quote: 'we have two employees' }), icp: () => '' });
  assert.equal((await liar.review({ ...x, call: { ...x.call, emailRec: 'recOther00000001' } })).verdict, 'Unreadable');
  // A recording Cole can't open, and no Claude key.
  const closed = coleReviewer(db, cfg(), { transcript: async () => ({ why: 'Cole can\'t open zoom.us recordings yet' }) });
  assert.match((await closed.review({ ...x, call: { ...x.call, emailRec: 'recOther00000002' }, link: 'https://zoom.us/rec/1' })).reason, /zoom/);
  assert.equal(quoteFound('We are a  $40M beauty brand', transcript), true);
  assert.equal(fathomKey('https://fathom.video/share/AbC-12'), 'AbC-12');
});

// ---------- the run: billed once, cards, UNKNOWN ----------
test('each meeting is billed once ever: the draft claims the calls; a second run finds them billed; ❌ frees them', { skip }, async () => {
  const at = store(); const xf = fakeXero();
  const d = { db, cfg: cfg(), at: at as any, xero: xf.x, reviewer: null, now: NOW };
  const r1 = await P.makeRun(d, await P.planRun(d, scroll(), NOV));
  assert.equal(r1.status, 'made');
  assert.ok(xf.calls.includes(`draft ppc-draft:${r1.runId}`));
  assert.ok(!xf.calls.some((c) => /^(approve|pay|sent)/.test(c)), 'the draft never approves, pays or sends');
  const card = Object.values(at.tables[DECISIONS])[0];
  assert.equal(card[DF.action], P.PPC.sendAction); assert.equal(card[DF.agent], 'Ledger'); assert.equal(card[DF.status], 'New');
  assert.deepEqual(JSON.parse(String(card[DF.actionInput])), { runId: r1.runId });
  const ci = Object.values(at.tables[P.CLIENT_INVOICES_T])[0];
  assert.equal(ci[P.CIF.hide], true); assert.equal(ci[P.CIF.status], 'Draft'); assert.equal(ci[P.CIF.batch], `engine:ppc:${r1.runId}`); assert.match(String(ci[P.CIF.evidence]), /^Source: engine/);
  // Same period again → exists. A later, overlapping view → the calls show as already billed.
  assert.equal((await P.makeRun(d, await P.planRun(d, scroll(), NOV))).status, 'exists');
  const later = await P.planRun(d, scroll(), { start: '2026-11-01', end: '2026-11-30', label: 'x' });
  assert.equal(later.view.billed.length, 0);
  assert.ok(later.view.excluded.every((j) => j.excluded === 'billed' || j.excluded === 'no_show'));
  // Alex rejects the card (❌): the run is rejected and its calls are free again; the Xero draft is never deleted.
  const decId = Object.keys(at.tables[DECISIONS])[0];
  at.tables[DECISIONS][decId][DF.status] = 'Rejected';
  assert.equal(await P.syncRejected(db, at as any), 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM ppc_billed_calls')).rows[0].n, 0);
  assert.match(String(Object.values(at.tables[P.CLIENT_INVOICES_T])[0][P.CIF.evidence]), /never deletes/);
  // Old billing records (the n8n coverage baseline) are never billed again.
  at.tables[P.COVERAGE_T] = { recCov1: { [P.COVF.id]: `${SCROLL}:emails:recMeetQualified1:opening`, [P.COVF.client]: [SCROLL], [P.COVF.source]: ['recMeetQualified1'], [P.COVF.status]: 'Excluded' } };
  const v2 = (await P.planRun(d, scroll(), NOV)).view;
  assert.equal(v2.excluded.find((j) => j.call.emailRec === 'recMeetQualified1')?.excluded, 'settled');
});

test('duplicates, two-client rows and calls still to come are not billed', () => {
  const c = scroll();
  const rows = [
    { id: 'recA', fields: email({ lead: 'Ann', email: 'ann@x.example', company: 'X', day: '2026-11-05' }) },
    { id: 'recB', fields: email({ lead: 'Ann', email: 'ann@x.example', company: 'X', day: '2026-11-05' }) },
    { id: 'recC', fields: { ...email({ lead: 'Cy', email: 'cy@y.example', company: 'Y', day: '2026-11-06' }), [P.MF.clients]: [SCROLL, 'recOtherClient01'] } },
    { id: 'recD', fields: email({ lead: 'Di', email: 'di@z.example', company: 'Z', day: '2026-11-29' }) },
    { id: 'recE', fields: email({ lead: 'Ed', email: 'ed@z.example', company: 'Z', booked: '2026-11-08T15:00:00.000Z' }) },
  ];
  const calls = P.callsFrom(rows, new Map(), c, NOV);
  const { keep, dupes } = P.dedupe(calls);
  assert.deepEqual(dupes.map((x) => x.call.emailRec), ['recB']);
  const j = keep.map((x) => P.judgeCall(x, { period: NOV, today: '2026-11-28' }));
  assert.equal(j.find((x) => x.call.emailRec === 'recC')?.excluded, 'other_client');
  assert.equal(j.find((x) => x.call.emailRec === 'recD')?.excluded, 'not_held');
  assert.match(j.find((x) => x.call.emailRec === 'recE')!.why, /booking day used/);
  const moved = P.judgeCall({ ...keep[0], feedback: { rec: 'f', status: 'New Date', notes: '', link: '', newDate: '2026-12-03', created: '' } }, { period: NOV, today: '2026-12-01' });
  assert.equal(moved.excluded, 'rescheduled');
});

test('UNKNOWN rate, currency or cadence: no Xero draft, the card says UNKNOWN and ✅ sends nothing', { skip }, async () => {
  const at = store(); const xf = fakeXero();
  const c = P.toClient({ id: SCROLL, fields: scrollWs({ rate: null, currency: '' }) });
  const d = { db, cfg: cfg(), at: at as any, xero: xf.x, reviewer: null, now: NOW };
  const plan = await P.planRun(d, c, NOV);
  assert.deepEqual(plan.view.blocking, ['billing rate UNKNOWN', 'invoice currency UNKNOWN']);
  assert.equal(plan.view.total, null);
  const r = await P.makeRun(d, plan);
  assert.equal(r.status, 'blocked_card');
  assert.ok(!xf.calls.some((x) => x.startsWith('draft')));
  const card = Object.values(at.tables[DECISIONS])[0];
  assert.match(String(card[DF.title]), /UNKNOWN/); assert.match(String(card[DF.fix]), /^Nothing drafted: billing rate UNKNOWN/);
  const mail = fakeMail();
  const s = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true);
  assert.equal(s.done, false); assert.match(s.message, /^Nothing sent: billing rate UNKNOWN/);
  assert.equal(mail.sent.length, 0); assert.ok(!xf.calls.some((x) => /^(approve|pay)/.test(x)));
  // No Xero contact by id and none (or two) by name: no draft either.
  const noContact = await P.planRun({ ...d, xero: fakeXero({ contactsByName: async () => [] }).x }, P.toClient({ id: SCROLL, fields: scrollWs({ xeroContact: '' }) }), NOV);
  assert.match(noContact.view.blocking.join(), /no Xero contact called "GLOBALMEDIAGROUP LTD"/);
});

// ---------- the card's ✅ ----------
test('Commas vs Wise vs Ramp card text: Commas = "Charge $X in Commas, then ✅ (Mark paid)"; Wise = approve + email To/Cc', () => {
  const base = { total: 840, currency: 'USD', xero: { id: 'i', number: 'INV-0101', link: '' }, blocking: [] as string[] };
  { // an earlier "CC" in prose must not swallow the Cc list into To (Scroll Stop's real note, 2026-12-02)
    const r = P.recipientsOf({ routeNotes: 'Delivery needed because Xero API exact CC semantics are not proven. One operator sends To james@scrollstop.example and Cc jordan@scrollstop.example plus tina@scrollstop.example. Record evidence.', billingEmail: '' });
    assert.deepEqual(r.to, ['james@scrollstop.example']);
    assert.deepEqual(r.cc, ['jordan@scrollstop.example', 'tina@scrollstop.example']);
  }
  const rcpt = P.recipientsOf({ routeNotes: 'send To james@scrollstop.example and Cc jordan@scrollstop.example plus tina@scrollstop.example. Record evidence.', billingEmail: '' });
  assert.deepEqual(rcpt.to, ['james@scrollstop.example']); assert.deepEqual(rcpt.cc, ['jordan@scrollstop.example', 'tina@scrollstop.example']);
  const wise = P.proposedLine({ ...base, payment: { method: 'Wise', mode: 'email', source: '' }, recipients: rcpt });
  assert.equal(wise, 'Make a $840 payment request in Wise, paste its link on this card in HQ, then ✅: I approve Xero invoice INV-0101 and email it To james@scrollstop.example, Cc jordan@scrollstop.example, tina@scrollstop.example with the Wise link (they pay by Wise).');
  assert.equal(P.proposedLine({ ...base, payment: { method: 'bank transfer', mode: 'email', source: '' }, recipients: rcpt }), 'On ✅ I approve Xero invoice INV-0101 and email it To james@scrollstop.example, Cc jordan@scrollstop.example, tina@scrollstop.example (they pay by bank transfer).');
  assert.equal(P.wiseLinkOf(' https://wise.com/pay/r/-TjqJjmcfguM1og '), 'https://wise.com/pay/r/-TjqJjmcfguM1og');
  assert.equal(P.wiseLinkOf('https://evil.example/wise.com/pay/r/x'), '');
  assert.equal(P.wiseLinkOf('wise.com/pay/r/x'), '');
  const commas = P.proposedLine({ ...base, payment: { method: 'Commas', mode: 'commas', source: '' }, recipients: rcpt });
  assert.match(commas, /^Charge \$840 in Commas \(card on file\), then tap ✅ \(Mark paid\): I record the payment on Xero invoice INV-0101 and send it To james@/);
  assert.match(commas, /I never charge the card myself/);
  assert.match(P.proposedLine({ ...base, payment: { method: 'Ramp', mode: 'ramp', source: '' }, recipients: rcpt }), /Ramp vendor portal; it is never emailed/);
  assert.match(P.proposedLine({ ...base, payment: { method: 'Wise', mode: 'email', source: '' }, recipients: { to: [], cc: [], source: '' } }), /^Billing contact UNKNOWN: ✅ sends nothing/);
  assert.match(P.proposedLine({ ...base, payment: { method: 'UNKNOWN', mode: 'unknown', source: '' }, recipients: rcpt }), /^Payment method UNKNOWN/);
  // Where the method comes from: the agreement records, else the P/L snapshot, Ramp route first.
  const pl = '| Client | Monthly | Calls | Date / processor |\n|---|---:|---:|---|\n| The Marketing Cartel | $1,250 | $175 | 28th / Commas | x |\n| Global Media Group / Scroll Stop (sheet: Scroll Stop) | blank | $280 | 30th / Wise | y |';
  assert.equal(P.paymentOf(scroll(), pl).method, 'Wise');
  assert.equal(P.paymentOf(P.toClient({ id: CARTEL, fields: wsRow({ name: 'The Marketing Cartel' }) }), pl).mode, 'commas');
  assert.equal(P.paymentOf(P.toClient({ id: 'recH', fields: wsRow({ name: 'Human Marketing', route: 'Ramp' }) }), pl).mode, 'ramp');
  assert.equal(P.paymentOf(P.toClient({ id: 'recQ', fields: wsRow({ name: 'Nobody Known' }) }), pl).method, 'UNKNOWN');
  // The card's action: Commas → Mark paid; both go to ledger.ppc_send, which only Alex approves and auto-approve holds.
  assert.equal(P.cardFields({ ...fakeView(), payment: { method: 'Commas', mode: 'commas', source: '' } } as P.RunView)[DF.action], P.PPC.paidAction);
  assert.equal(P.cardFields(fakeView())[DF.action], P.PPC.sendAction);
  assert.ok(HOLD_ACTIONS[P.PPC.sendAction] && HOLD_ACTIONS[P.PPC.paidAction]);
  assert.ok(STAGES[P.PPC.sendStage] && STAGES[P.PPC.billStage]);
});
function fakeView(): P.RunView {
  return { clientRec: SCROLL, client: 'GLOBALMEDIAGROUP LTD', period: NOV, rate: 280, currency: 'USD', billed: [], excluded: [], flags: [], total: 0, payment: { method: 'Wise', mode: 'email', source: '' }, recipients: { to: ['a@b.example'], cc: [], source: '' }, cadenceSource: '', dueDays: 7, blocking: [], holds: [] };
}

test('nothing is sent or charged without the ✅ step live: dry run changes nothing; live Wise = approve + one email; Commas = record payment', { skip }, async () => {
  const at = store(); const xf = fakeXero(); const mail = fakeMail();
  const d = { db, cfg: cfg(), at: at as any, xero: xf.x, reviewer: null, now: NOW };
  const plan = await P.planRun({ ...d, plSnapshot: '| Global Media Group / Scroll Stop | blank | $280 | 30th / Wise |' }, scroll(), NOV);
  const r = await P.makeRun(d, plan);
  const before = xf.calls.length;
  // ledger.ppc_send not in LIVE_STAGES → a dry run.
  const WISE = 'https://wise.com/pay/r/-TjqJjmcfguM1og';
  // Wise client (2026-12-02): the card asks for this invoice's Wise link; without it ✅ sends nothing.
  assert.deepEqual(JSON.parse(String(Object.values(at.tables[DECISIONS])[0][DF.actionInput])), { runId: r.runId, needsWiseLink: true });
  const noLink = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true);
  assert.match(noLink.message, /^Nothing sent: no Wise payment link/);
  const bad = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true, 'https://example.com/pay');
  assert.match(bad.message, /^Nothing sent: no Wise payment link/);
  const dry = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', false, WISE);
  assert.match(dry.message, /^Dry run \(ledger\.ppc_send is not in LIVE_STAGES\): would approve INV-0101 and email it To james@scrollstop\.example, Cc jordan@.* with the Wise link https:\/\/wise\.com\/pay\/r\/-TjqJjmcfguM1og/);
  assert.equal(mail.sent.length, 0); assert.ok(!xf.calls.slice(before).some((c) => /^(approve|pay|sent)/.test(c)));
  assert.equal((await db.query('SELECT status FROM ppc_runs WHERE id=$1', [r.runId])).rows[0].status, 'card');
  // Gmail not connected: nothing at all.
  const off = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: fakeMail(false).m }, r.runId!, 'Alex', true, WISE);
  assert.match(off.message, /^Nothing sent: Gmail is not connected/);
  // Live: approve, one email (To James, Cc Jordan and Tina), marked sent; a second ✅ does nothing.
  const live = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true, WISE);
  assert.equal(live.done, true);
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].to, 'james@scrollstop.example'); assert.equal(mail.sent[0].cc, 'jordan@scrollstop.example, tina@scrollstop.example');
  assert.match(mail.sent[0].body, /2 calls at \$280 = \$560, due in 7 days/); assert.match(mail.sent[0].body, /Pay by Wise: https:\/\/wise\.com\/pay\/r\/-TjqJjmcfguM1og\nView the invoice: https:\/\/in\.xero\.example\/abc/);
  assert.doesNotMatch(mail.sent[0].body, /View and pay/);
  assert.ok(xf.calls.includes('approve inv-1') && xf.calls.includes('sent inv-1')); assert.ok(!xf.calls.some((c) => c.startsWith('pay')));
  const again = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true, WISE);
  assert.equal(again.done, false); assert.equal(mail.sent.length, 1);
  const ci = Object.values(at.tables[P.CLIENT_INVOICES_T])[0];
  assert.equal(ci[P.CIF.status], 'Awaiting Payment'); assert.equal(ci[P.CIF.hide], false);

  // Commas: ✅ = Mark paid (Alex charged in Commas): approve, record the payment, send; never a charge.
  await db.query('DELETE FROM ppc_billed_calls'); await db.query('DELETE FROM ppc_runs');
  const at2 = store(); const x2 = fakeXero(); const mail2 = fakeMail();
  const d2 = { db, cfg: cfg(), at: at2 as any, xero: x2.x, reviewer: null, now: NOW };
  const c2 = P.toClient({ id: SCROLL, fields: scrollWs({ terms: '$280 per qualified call via Commas; monthly on day 30' }) });
  const r2 = await P.makeRun(d2, await P.planRun(d2, c2, NOV));
  assert.match(String(Object.values(at2.tables[DECISIONS])[0][DF.fix]), /^Charge \$560 in Commas/);
  const paid = await P.ppcSend({ db, cfg: cfg(), at: at2 as any, xero: x2.x, mail: mail2.m }, r2.runId!, 'Alex', true);
  assert.equal(paid.done, true);
  assert.ok(x2.calls.includes('pay inv-1 560'));
  assert.match(mail2.sent[0].body, /paid with the card on file/);
  assert.equal((await db.query('SELECT status FROM ppc_runs WHERE id=$1', [r2.runId])).rows[0].status, 'paid');
});

test('unknown billing contact: the draft is made, but ✅ sends nothing', { skip }, async () => {
  const at = store(); const xf = fakeXero(); const mail = fakeMail();
  const d = { db, cfg: cfg(), at: at as any, xero: xf.x, reviewer: null, now: NOW };
  const c = P.toClient({ id: SCROLL, fields: scrollWs({ routeNotes: '', billingEmail: '', terms: '$280 USD per qualified call via Wise; monthly on day 30' }) });
  const plan = await P.planRun(d, c, NOV);
  assert.equal(plan.view.recipients.to.length, 0);
  const r = await P.makeRun(d, plan);
  assert.equal(r.status, 'made');
  assert.match(String(Object.values(at.tables[DECISIONS])[0][DF.fix]), /Billing contact UNKNOWN/);
  const s = await P.ppcSend({ db, cfg: cfg(), at: at as any, xero: xf.x, mail: mail.m }, r.runId!, 'Alex', true);
  assert.match(s.message, /^Nothing sent: billing contact UNKNOWN/);
  assert.equal(mail.sent.length, 0); assert.ok(!xf.calls.some((x) => /^approve/.test(x)));
});
