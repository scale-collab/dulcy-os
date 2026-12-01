// Alex's portal walkthrough round 2 (2026-11-30): meetings with Dulcy (call + sales training), Getting started on Home,
// the Leads pipeline (columns, pages, filters, the totals strip), "View receipt" (Xero online invoice), every onboarding
// question, and a notification switch for every client-facing automation.
// No database, no real services: a fake Airtable and a fake Xero.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACES, XF } from '../src/hq/inbox.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import {
  _resetPortalCache, meetingKind, nextMeetings, opaque, PIPE_PAGE, portalRoute, filterRows, type PipelineRow,
} from '../src/hq/portal.js';
import { onboardingChanges } from '../src/hq/portalWrites.js';
import { DEAL, EAO, INV, MEET, ONB_CLIENT, ONBOARDING_EDITABLE, T } from '../src/hq/portalFields.js';
import { NOTIFY_KEYS, noteKeyOf } from '../src/hq/clientNotifyPrefs.js';

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A = rec('Twenty'), B = rec('Bolt'), ONB = rec('OnbA');
const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
const ahead = (d: number) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);
const XID = '6ca569b1-e3a4-4cef-aec3-2a11516329c3';
let tables: Record<string, Record<string, Record<string, unknown>>>;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
};
const user = (clientRec: string) => ({ id: 1, email: 'pat@x.com', name: 'Pat Doe', role: 'client' as const, clientRec });
const get = async (sub: string, opts: Parameters<typeof portalRoute>[5] = {}, who = A) => (await portalRoute(at, user(who), sub, undefined, undefined, opts)) as { status: number; body: any };

beforeEach(() => {
  _resetPortalCache();
  const leads: Record<string, Record<string, unknown>> = {};
  // 35 new interested leads (more than one page), 2 booked (one with a call to come), 1 call done, 1 won, 1 lost.
  for (let i = 0; i < 35; i++) leads[rec(`N${String(i).padStart(3, "0")}x`)] = { [EF.leadName]: `New ${i}`, [EF.company]: i === 3 ? 'Acme Dental' : 'Co', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.clientHandling]: true, [EF.latestReplyAt]: ago(5 + i), [EF.stage]: 'New Interested' };
  Object.assign(leads, {
    [rec('EBook')]: { [EF.leadName]: 'Ann Booked', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(10), [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: ago(9) },
    [rec('ESoon')]: { [EF.leadName]: 'Sue Soon', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(2), [EF.stage]: 'Booked Meeting', [XF.callBookedAt]: ahead(3) },
    [rec('EHeld')]: { [EF.leadName]: 'Hal Held', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(30), [EF.stage]: 'Completed Meeting', [XF.meetingBookedAt]: ago(25) },
    [rec('EWon')]: { [EF.leadName]: 'Wes Won', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(60), [EF.stage]: 'Closed Deal', [XF.meetingBookedAt]: ago(55) },
    [rec('ELost')]: { [EF.leadName]: 'Lou Lost', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(40), [EF.stage]: 'Lost' },
    [rec('EBea')]: { [EF.leadName]: 'Bea Bolt', [EF.workspace]: '21', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(3), [EF.stage]: 'Booked Meeting', [XF.meetingBookedAt]: ago(2) },
  });
  tables = {
    [WORKSPACES]: {
      [A]: { Name: 'Twenty West Media', Status: 'Active', ID: '11', 'Cold Email': true, Onboarding: [ONB] },
      [B]: { Name: 'Bolt Legal', Status: 'Active', ID: '21', 'Cold Email': true },
    },
    [CAMPAIGNS_T]: {
      [rec('CPrep')]: { [KF.name]: 'TW Gyms', [KF.status]: 'Draft', [KF.stage]: 'Client Review', [KF.client]: [A], [KF.replies]: 40, [KF.interested]: 6 },
    },
    [EMAILS]: leads,
    [T.closedDeals]: { [rec('DWon')]: { [DEAL.lead]: rec('EWon'), [DEAL.value]: 12000, [DEAL.created]: ago(50) } },
    [T.emailOverview]: { [rec('EaoAll')]: { [EAO.period]: 'All time', [EAO.client]: [A], [EAO.replies]: 80, [EAO.interested]: 12 } },
    [T.invoices]: {
      [rec('InvPaid1')]: { [INV.id]: 'INV-1', [INV.amount]: 3000, [INV.status]: 'Paid', [INV.client]: [A], [INV.date]: ago(20), [INV.xeroId]: XID },
      [rec('InvPaid2')]: { [INV.id]: 'INV-2', [INV.amount]: 3000, [INV.type]: 'Successful', [INV.client]: [A], [INV.date]: ago(50) },
      [rec('InvOld')]: { [INV.id]: 'INV-0', [INV.amount]: 9999, [INV.status]: 'Paid', [INV.client]: [A], [INV.date]: ago(500) },
      [rec('InvBolt')]: { [INV.id]: 'B-1', [INV.amount]: 1, [INV.status]: 'Paid', [INV.client]: [B], [INV.date]: ago(5), [INV.xeroId]: XID },
    },
    [T.meetings]: {
      [rec('MCall')]: { [MEET.title]: 'Pat Doe: Talk with Alexander', [MEET.date]: ahead(4), [MEET.client]: [A] },
      [rec('MOther')]: { [MEET.title]: 'Dulcy Meeting', [MEET.date]: ahead(2), [MEET.client]: [A] },
      [rec('MPast')]: { [MEET.title]: 'Sales Training with Alexander', [MEET.date]: ago(3).slice(0, 10), [MEET.client]: [A] },
    },
    [T.onboarding]: { [ONB]: { [ONB_CLIENT]: [A], fldVkfXhGnNgKwDYN: 'Twenty West Media', fldtq9oNmDpGQJBS6: ['11-20', '21-50'], fldMS7UQ2JXlfxHlH: [{ filename: 'leads.csv', url: 'https://dl.airtable.com/x/leads.csv' }], fld30MCMI88q4c3VE: 'SECRET-PW' } },
  };
});

test('meetings with Dulcy: the kind comes from the title (no type field); the next of each kind; UNKNOWN kind is "other"', async () => {
  assert.equal(meetingKind('Pete Michaud: Talk with Alexander'), 'call');
  assert.equal(meetingKind('Sales Training with Alexander'), 'training');
  assert.equal(meetingKind('Dulcy Meeting'), null);
  assert.equal(meetingKind('Wilbur Hilton and Alexander Woung'), null);
  const home = (await get('/home')).body;
  assert.equal(home.meetings.call.title, 'Pat Doe: Talk with Alexander');
  assert.equal(home.meetings.training, null, 'the training was in the past: none booked → Book');
  assert.equal(home.meetings.other.title, 'Dulcy Meeting');
  assert.deepEqual(nextMeetings([]), { call: null, training: null, other: null });
});

test('Getting started is on Home until the first campaign is live, with the progress and the next step', async () => {
  let p = (await get('/home')).body.pathway;
  assert.equal(p.onHome, true);
  assert.equal(p.steps.length, 5);
  assert.equal(p.next, 'Onboarding form filled in');
  assert.equal(p.done, 3, "set up, ready for review, first meeting booked");
  tables[CAMPAIGNS_T][rec('CLive')] = { [KF.name]: 'TW Live', [KF.status]: 'Active', [KF.client]: [A] };
  _resetPortalCache();
  p = (await get('/home')).body.pathway;
  assert.equal(p.onHome, false, 'first campaign live: back to Account only');
});

test('Leads pipeline: data stages as columns, pages of cards, server filters, the client only', async () => {
  const r = (await get('/pipeline')).body;
  assert.deepEqual(r.columns.map((c: any) => [c.key, c.count]), [['new', 35], ['talking', 0], ['booked', 2], ['held', 1], ['won', 1], ['lost', 1]]);
  const nw = r.columns[0];
  assert.equal(nw.leads.length, PIPE_PAGE);
  assert.equal(nw.more, true);
  assert.ok(!JSON.stringify(r).includes('Bea Bolt'), "Bolt's lead is not in Twenty West's pipeline");
  assert.ok(nw.leads.every((l: any) => l.message.length <= 140), 'compact cards');
  // Show more: the next page of one column.
  const more = (await get('/pipeline', { query: new URLSearchParams({ col: 'new', offset: String(PIPE_PAGE) }) })).body;
  assert.deepEqual([more.key, more.leads.length, more.more], ['new', 5, false]);
  assert.equal((await get('/pipeline', { query: new URLSearchParams({ col: 'nope' }) })).status, 404);
  // Filters: a search, and "call feedback needed".
  const s = (await get('/pipeline', { query: new URLSearchParams({ q: 'acme' }) })).body;
  assert.equal(s.shown, 1); assert.equal(s.columns[0].leads[0].name, 'New 3');
  const due = (await get('/pipeline', { query: new URLSearchParams({ due: '1' }) })).body;
  assert.deepEqual(due.columns.flatMap((c: any) => c.leads.map((l: any) => l.name)).sort(), ['Ann Booked', 'Hal Held', 'Wes Won']);
  assert.equal(r.needFeedback, 3);
  // The Meetings view: booked meetings newest first (the call still to come first).
  const m = (await get('/pipeline', { query: new URLSearchParams({ view: 'meetings' }) })).body;
  assert.deepEqual(m.meetings.map((x: any) => x.name), ['Sue Soon', 'Ann Booked', 'Hal Held', 'Wes Won']);
  assert.equal(filterRows([{ name: 'A', company: 'B', feedbackDue: false } as PipelineRow], { q: 'zz' }).length, 0);
});

test('Leads totals strip: real numbers only, all time; investment per meeting from paid invoices; interested → meeting; UNKNOWN = null', async () => {
  const t = (await get('/pipeline')).body.totals;
  assert.equal(t.interested, 40);
  assert.equal(t.meetings, 4);
  assert.deepEqual([t.deals, t.dealValue], [1, 12000]);
  // All time (2026-11-30): 3,000 + 3,000 + 9,999 paid (Bolt's is not Twenty West's) ÷ 4 meetings.
  assert.deepEqual(t.perMeeting, { value: 4000, currency: 'USD', paid: 15999, meetings: 4 });
  assert.equal(t.toMeetingPct, 10, 'Interested → meeting: 4 meetings of 40 interested leads');
  assert.equal(t.range, 'All time');
  // No paid invoice: UNKNOWN. Two currencies: UNKNOWN. No replies: UNKNOWN.
  for (const k of Object.keys(tables[T.invoices])) tables[T.invoices][k][INV.status] = 'Awaiting Payment';
  delete tables[T.invoices][rec('InvPaid2')][INV.type];
  tables[T.emailOverview] = {}; tables[CAMPAIGNS_T] = {};
  _resetPortalCache();
  const u = (await get('/pipeline')).body.totals;
  assert.equal(u.perMeeting, null);
  assert.equal(u.toMeetingPct, 10, 'from the leads themselves, not the email totals');
  tables[T.invoices][rec('InvPaid1')][INV.status] = 'Paid';
  tables[T.invoices][rec('InvPaid2')][INV.status] = 'Paid'; tables[T.invoices][rec('InvPaid2')][INV.currency] = 'EUR';
  _resetPortalCache();
  assert.equal((await get('/pipeline')).body.totals.perMeeting, null, 'two currencies: not added together');
});

test('billing: "View receipt" only with a Xero ID and Xero connected; the public page of the client\'s own invoice only', async () => {
  const asked: string[] = [];
  const xero = { async get(path: string) { asked.push(path); return { OnlineInvoices: [{ OnlineInvoiceUrl: 'https://in.xero.com/AbCdEf123' }] }; } };
  const off = (await get('/billing')).body.items;
  assert.ok(off.every((i: any) => i.view === ''), 'no Xero connected: no receipt link');
  const items = (await get('/billing', { xero })).body.items;
  assert.deepEqual(items.map((i: any) => [i.number, i.view]), [['INV-1', 'invoice'], ['INV-2', ''], ['INV-0', '']]);
  assert.ok(!JSON.stringify(items).includes(XID), 'the Xero ID never reaches the browser');
  const r = await get(`/invoice/${opaque(rec('InvPaid1'))}`, { xero });
  assert.deepEqual([r.status, r.body.url], [200, 'https://in.xero.com/AbCdEf123']);
  assert.deepEqual(asked, [`Invoices/${XID}/OnlineInvoice`]);
  // Another client's invoice (same Xero ID): not in this portal.
  assert.equal((await get(`/invoice/${opaque(rec('InvBolt'))}`, { xero })).status, 404);
  // No Xero ID: a plain message, no call.
  assert.equal((await get(`/invoice/${opaque(rec('InvPaid2'))}`, { xero })).status, 404);
  // Xero answers something that is not its public invoice page: refused.
  const odd = { async get() { return { OnlineInvoices: [{ OnlineInvoiceUrl: 'https://evil.test/x' }] }; } };
  assert.equal((await get(`/invoice/${opaque(rec('InvPaid1'))}`, { xero: odd })).status, 404);
  const down = { async get() { throw new Error('Xero down'); } };
  assert.equal((await get(`/invoice/${opaque(rec('InvPaid1'))}`, { xero: down })).status, 502);
});

test('onboarding: every form question is shown (never a credential); multiple selects write a list; files are read only', async () => {
  const onb = (await get('/onboarding')).body;
  // 2026-12-01: exactly the live form's questions (43; the calendar link only when they have one or answered it).
  assert.equal(onb.fields.length, ONBOARDING_EDITABLE.length - 1);
  assert.ok(onb.fields.length >= 40, `${onb.fields.length} questions`);
  const s = JSON.stringify(onb);
  assert.ok(!s.includes('SECRET-PW') && !s.includes('fld'), 'no credential, no field ID');
  assert.equal(onb.fields.find((f: any) => f.key === 'size').value, '11-20, 21-50');
  assert.deepEqual(onb.fields.find((f: any) => f.key === 'prospectList').files, [{ name: 'leads.csv', href: 'https://dl.airtable.com/x/leads.csv' }]);
  // Groups come in the form's order.
  const groups = [...new Set(onb.fields.map((f: any) => f.group))];
  assert.deepEqual(groups, ['Basic Info', 'Calendar Questions', 'Offer, Fulfillment & Results', 'Proof & Assets', 'Your Ideal Client', 'Goals & Expectations']);
  const cur = tables[T.onboarding][ONB];
  assert.deepEqual(onboardingChanges(cur, { size: '21-50, 11-20' }).fields, {}, 'same choices: nothing written');
  assert.deepEqual(onboardingChanges(cur, { size: '1-10, 11-20' }).fields, { fldtq9oNmDpGQJBS6: ['1-10', '11-20'] });
  assert.deepEqual(onboardingChanges(cur, { size: '' }).fields, { fldtq9oNmDpGQJBS6: [] });
  assert.ok(onboardingChanges(cur, { size: '7-9' }).error, 'not a choice');
  assert.ok(onboardingChanges(cur, { prospectList: 'x' }).error, 'files are not written from the portal');
  assert.ok(onboardingChanges(cur, { linkedinPassword: 'x' }).error);
});

test('notifications: a switch for every client-facing automation type (task, document, weekly report included)', () => {
  assert.deepEqual(NOTIFY_KEYS, ['interested', 'meetings', 'campaignReview', 'campaignStatus', 'summary', 'tasks', 'documents', 'weeklyReport']);
  // Every Client Notifications Type except System (billing / system notices, never switched off) has a switch.
  for (const t of ['Task', 'Lead', 'Campaign', 'Booked Meeting', 'Document', 'Call Feedback']) assert.notEqual(noteKeyOf(t), null, t);
  assert.equal(noteKeyOf('System'), null);
});
