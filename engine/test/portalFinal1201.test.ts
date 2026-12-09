// Alex's final portal walkthrough (2026-12-01): the lead page's job title / phone / company address (from the lead's own
// EmailBison workspace, doubtful values hidden), the onboarding answers = exactly the live form's questions in its sections,
// each notification's View target (this client's own lead or campaign only), and the per-login channel rules.
// No database, no real services: a fake Airtable and a fake EmailBison read. Fake people only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACES } from '../src/hq/inbox.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF, RA } from '../src/agents/emailsFields.js';
import { _resetPortalCache, noteSubject, noteTarget, opaque, portalRoute, slice, clientSource } from '../src/hq/portal.js';
import { NOTE, ONB_CLIENT, T } from '../src/hq/portalFields.js';
import { _resetLeadInfoCache, leadExtras, leadExtrasFrom, phoneOf } from '../src/hq/portalLeadInfo.js';
import { ONBOARDING_QUESTIONS, ONBOARDING_SECRET_FIELDS, ONBOARDING_SECTIONS, onboardingAnswers } from '../src/hq/onboardingQuestions.js';
import { defaultUserPrefs, etSlot, noteEmail, normalizeUserPrefs, parseChannelChange } from '../src/hq/portalNotify.js';
import { DEFAULT_PREFS } from '../src/hq/clientNotifyPrefs.js';
import { onboardingChanges } from '../src/hq/portalWrites.js';

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const DU = rec('DulcyWs'), HM = rec('HumanMkt');
const ONB = rec('OnbDulcy');
let tables: Record<string, Record<string, Record<string, unknown>>>;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
};
const user = (clientRec: string) => ({ id: 1, email: 'pat@x.test', name: 'Pat Doe', role: 'client' as const, clientRec });
const reads: [number, string][] = [];
const bison: Record<string, Record<string, any>> = {
  'anne@brown.test': { title: 'Owner', company: 'Brown Bakery', custom_variables: [{ name: 'Phone', value: '+1 512 555 0100' }, { name: 'City', value: 'Austin' }, { name: 'State', value: 'TX' }, { name: 'Company Address', value: '12 Main St' }, { name: 'Zip', value: '78701' }] },
  // The live case: "city" holds copy text, not a city.
  'ron@plumb.test': { title: 'President', custom_variables: [{ name: 'city', value: 'I noticed you guys do roofing work' }, { name: 'phone', value: '714-632-8989' }] },
};
const bisonLead = async (ws: number, email: string) => { reads.push([ws, email]); return bison[email] ?? null; };
const get = async (sub: string, who = DU) => (await portalRoute(at as any, user(who), sub, undefined, undefined, { bisonLead })) as { status: number; body: any };
const row = (ws: string, client: string, o: Record<string, unknown>) => ({ [EF.workspace]: ws, [RA.clients]: [client], [RA.wsRecord]: client, [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested', [EF.latestReplyAt]: '2026-11-30T21:57:00.000Z', ...o });

beforeEach(() => {
  _resetPortalCache(); _resetLeadInfoCache(); reads.length = 0;
  tables = {
    [WORKSPACES]: {
      [DU]: { Name: 'Dulcy', Status: 'Active', ID: '2', 'Cold Email': true, Onboarding: [ONB] },
      [HM]: { Name: 'Human Marketing', Status: 'Active', ID: '72', 'Cold Email': true },
    },
    [CAMPAIGNS_T]: {
      [rec('CampRev')]: { [KF.name]: '[Dulcy] Bakeries - Direct', [KF.client]: [DU], [KF.status]: 'Draft', [KF.stage]: 'Client Review' },
      [rec('CampHM')]: { [KF.name]: '[Human Marketing] DTC Brands', [KF.client]: [HM], [KF.status]: 'Active' },
    },
    [EMAILS]: {
      [rec('Anne')]: row('2', DU, { [EF.leadName]: 'Anne Brown', [EF.leadEmail]: 'anne@brown.test', [EF.company]: 'Brown Bakery', [EF.campaign]: '[Dulcy] Bakeries - Direct' }),
      [rec('Manish')]: row('2', DU, { [EF.leadName]: 'Manish Rai', [EF.leadEmail]: 'manish@thesocialtrack.com', [EF.company]: 'The Social Track' }),
      [rec('Ron')]: row('2', DU, { [EF.leadName]: 'Ron Dymek', [EF.leadEmail]: 'ron@plumb.test', [EF.phone]: '(555) 010-0000' }),
      [rec('HmLead')]: row('72', HM, { [EF.leadName]: 'Zoe Other', [EF.leadEmail]: 'zoe@other.test' }),
    },
    [T.onboarding]: { [ONB]: { [ONB_CLIENT]: [DU], fldVkfXhGnNgKwDYN: 'Dulcy', fld0VGgkyZFQNOrUK: 'Yes, Series A', fldOgdWlZoDhMf3ZD: 'getdulcy.com', fld30MCMI88q4c3VE: 'SECRET-PW', fldKXY0EQRQdn6EUV: 'li@dulcy.test', fldRvFwsA7NtTwG1e: 'TOTPSECRET', fldlJLGSZvNXtwrbD: 'No', fldtq9oNmDpGQJBS6: ['11-20'] } },
    [T.notifications]: {},
  };
});

// ---------- 1. the lead page ----------
test('lead page: job title, phone and company address from the lead\'s own workspace; Emails phone first', async () => {
  const a = (await get(`/lead/${opaque(rec('Anne'))}`)).body;
  assert.deepEqual([a.name, a.title, a.company, a.phone, a.address], ['Anne Brown', 'Owner', 'Brown Bakery', '+1 512 555 0100', '12 Main St, Austin, TX 78701']);
  assert.deepEqual(reads, [[2, 'anne@brown.test']], 'one read, the lead\'s own workspace');
  await get(`/lead/${opaque(rec('Anne'))}`);
  assert.equal(reads.length, 1, 'cached');
  const r = (await get(`/lead/${opaque(rec('Ron'))}`)).body;
  assert.equal(r.title, 'President');
  assert.equal(r.phone, '(555) 010-0000', 'the Emails phone wins');
  assert.equal(r.address, '', 'copy text in "city" is never shown as an address');
});

test('lead page: nothing known = hidden (Manish Rai: no phone, title or address anywhere); a failing read hides them too', async () => {
  const m = (await get(`/lead/${opaque(rec('Manish'))}`)).body;
  assert.deepEqual([m.title, m.phone, m.address, m.company], ['', '', '', 'The Social Track']);
  _resetLeadInfoCache();
  const d = await portalRoute(at as any, user(DU), `/lead/${opaque(rec('Anne'))}`, undefined, undefined, { bisonLead: () => { throw new Error('no own key'); } }) as any;
  assert.equal(d.status, 200);
  assert.deepEqual([d.body.title, d.body.address], ['', '']);
  // Another client's lead is not found (and its workspace is never read).
  assert.equal((await get(`/lead/${opaque(rec('HmLead'))}`)).status, 404);
  assert.ok(!reads.some(([ws]) => ws === 72));
});

test('lead extras: pure rules', async () => {
  assert.equal(phoneOf('714-632-8989'), '714-632-8989');
  assert.equal(phoneOf('call me maybe'), '');
  assert.equal(phoneOf('12'), '');
  assert.deepEqual(leadExtrasFrom({ title: 'CEO', custom_variables: [{ name: 'location', value: 'Denver, CO' }] }), { title: 'CEO', phone: '', address: 'Denver, CO' });
  assert.deepEqual(leadExtrasFrom({ custom_variables: [{ name: 'country', value: 'United States' }] }).address, '', 'a country alone is not an address');
  assert.deepEqual(leadExtrasFrom({ custom_variables: [{ name: 'address', value: 'We help your team grow 3x faster' }] }).address, '');
  assert.deepEqual(leadExtrasFrom(null), { title: '', phone: '', address: '' });
  assert.deepEqual(await leadExtras(undefined, 2, 'a@b.test'), { title: '', phone: '', address: '' });
  assert.deepEqual(await leadExtras(async () => ({ title: 'X' }), 0, 'a@b.test'), { title: '', phone: '', address: '' }, 'no workspace: no read');
});

// ---------- 2. onboarding ----------
test('onboarding: exactly the live form\'s questions, in its sections and order; no old, internal or credential question', async () => {
  const onb = (await get('/onboarding')).body;
  assert.equal(onb.ready, true);
  assert.deepEqual(onb.sections.map((s: any) => s.title), [...ONBOARDING_SECTIONS]);
  const labels = onb.fields.map((f: any) => f.label);
  assert.equal(labels[0], 'Company Name');
  assert.ok(!labels.some((l: string) => /recently funded|Suggested domains|Job postings|LinkedIn|2FA secret|Password/i.test(l)), labels.join(' | '));
  assert.ok(!labels.includes('Please provide link below'), 'the calendar link is asked only when they have a link');
  const s = JSON.stringify(onb);
  assert.ok(!s.includes('SECRET-PW') && !s.includes('TOTPSECRET') && !s.includes('li@dulcy.test') && !s.includes('Series A') && !s.includes('getdulcy.com') && !s.includes('fld'));
  assert.equal(onb.fields.find((f: any) => f.key === 'size').value, '11-20');
  // The form's order inside a section.
  const goals = onb.fields.filter((f: any) => f.group === 'Goals & Expectations').map((f: any) => f.key);
  assert.deepEqual(goals, ['crm', 'closedOutbound', 'coldFunnel', 'salesFramework', 'revenueNow', 'revenueGoal', 'now', 'goal', 'team', 'last']);
  // Writes: only current questions.
  assert.ok(onboardingChanges({}, { funded: 'x' }).error, 'a question the form no longer asks is not written');
  assert.ok(onboardingChanges({}, { suggestedDomains: 'x' }).error, 'internal: not written');
  assert.deepEqual(onboardingChanges({}, { dream: 'acme.com' }).fields, { fldF4sn3RBUjgvuy3: 'acme.com' });
});

test('onboarding list: 43 questions, unique keys and fields, no credential field; the link shows once they have one', () => {
  assert.equal(ONBOARDING_QUESTIONS.length, 43);
  assert.equal(new Set(ONBOARDING_QUESTIONS.map((q) => q.key)).size, 43);
  assert.equal(new Set(ONBOARDING_QUESTIONS.map((q) => q.id)).size, 43);
  assert.ok(!ONBOARDING_QUESTIONS.some((q) => (ONBOARDING_SECRET_FIELDS as readonly string[]).includes(q.id)));
  const withLink = onboardingAnswers({ fldlJLGSZvNXtwrbD: 'Yes' }).find((s) => s.section === 'Calendar Questions')!;
  assert.deepEqual(withLink.questions.map((q) => q.key), ['hasCalendar', 'calendar']);
  assert.equal(onboardingAnswers(null).flatMap((s) => s.questions).length, 42, 'no record: every question but the conditional link, unanswered');
});

// ---------- 3. notifications ----------
test('notifications: View opens this client\'s own lead / campaign review; never another client\'s; else the list', async () => {
  const src = await clientSource(at as any, DU);
  const mine = slice(src!, DU)!;
  assert.equal(noteSubject('New Interested Lead - Anne Brown (Email)'), 'Anne Brown');
  assert.deepEqual(noteTarget(mine, 'Lead', 'New Interested Lead - Anne Brown (Email)'), { path: `lead/${opaque(rec('Anne'))}`, label: 'View lead' });
  assert.deepEqual(noteTarget(mine, 'Lead', 'New Interested Lead - anne@brown.test (Email)')?.path, `lead/${opaque(rec('Anne'))}`, 'by email too');
  assert.deepEqual(noteTarget(mine, 'Lead', 'New Interested Lead - Zoe Other (Email)'), { path: 'leads', label: 'View leads' }, 'another client\'s lead: never found');
  assert.deepEqual(noteTarget(mine, 'Booked Meeting', 'Meeting booked - Anne Brown'), { path: `lead/${opaque(rec('Anne'))}`, label: 'View meeting' });
  assert.deepEqual(noteTarget(mine, 'Call Feedback', 'Feedback Form Reminder - Anne Brown'), { path: `lead/${opaque(rec('Anne'))}/feedback`, label: 'Give feedback' });
  assert.deepEqual(noteTarget(mine, 'Campaign', 'Campaign Status Updated - [Dulcy] Bakeries - Direct'), { path: `campaign/${opaque(rec('CampRev'))}/review`, label: 'Review campaign' });
  assert.deepEqual(noteTarget(mine, 'Campaign', 'Campaign Status Updated - [Human Marketing] DTC Brands'), { path: 'campaigns', label: 'View campaigns' });
  assert.deepEqual(noteTarget(mine, 'Task', 'Record a video'), { path: 'tasks', label: 'View tasks' });
  assert.equal(noteTarget(mine, 'System', 'Investment Failed'), null);
  // The route carries it.
  tables[T.notifications][rec('NtAnne')] = { [NOTE.title]: 'New Interested Lead - Anne Brown (Email)', [NOTE.client]: [DU], [NOTE.type]: 'Lead', [NOTE.created]: '2026-11-30T21:57:00.000Z' };
  _resetPortalCache();
  const n = (await get('/notifications')).body.items;
  assert.deepEqual(n.map((x: any) => x.open?.label), ['View lead']);
});

test('channels: defaults, a change, Text only when set up on the server; the email text; Eastern slots', () => {
  const base = defaultUserPrefs({ ...DEFAULT_PREFS, summary: false });
  assert.deepEqual(base.interested, { sms: false, email: false, slack: true });
  assert.deepEqual(base.summary, { sms: false, email: false, slack: false }, 'Slack follows the client setting');
  assert.deepEqual(base.campaignReview, { sms: false, email: true, slack: true }, 'review email on by default (Alex 2026-12-09)');
  assert.deepEqual(normalizeUserPrefs({ interested: { email: true, sms: true, slack: 'x' } }, base).interested, { sms: true, email: true, slack: true }, 'a saved Text choice is kept (2026-12-01)');
  assert.deepEqual(normalizeUserPrefs({ interested: { sms: 'yes' } }, base).interested.sms, false, 'Text defaults off');
  assert.deepEqual(parseChannelChange({ prefs: { meetings: { email: true } } }), { change: { meetings: { email: true } } });
  assert.match(parseChannelChange({ prefs: { meetings: { sms: true } } }).error ?? '', /not set up yet/i, 'no Twilio on the server: Text cannot be turned on');
  assert.deepEqual(parseChannelChange({ prefs: { meetings: { sms: true } } }, true), { change: { meetings: { sms: true } } }, 'Twilio set: Text can be turned on');
  assert.deepEqual(parseChannelChange({ prefs: { meetings: { sms: false } } }), { change: { meetings: { sms: false } } });
  const m = noteEmail({ title: 'New Interested Lead - Anne Brown (Email)', message: 'Good news.', key: 'interested', path: 'lead/AbCdEfGhIjKl', portalUrl: 'https://portal.dulcy.io/' });
  assert.equal(m.subject, 'New Interested Lead - Anne Brown (Email)');
  assert.match(m.text, /Open it in your portal: https:\/\/portal\.dulcy\.io\/#\/lead\/AbCdEfGhIjKl/);
  assert.ok(!/airtable/i.test(m.text));
  assert.deepEqual(etSlot(new Date('2026-07-01T13:10:00Z')), { day: '2026-07-01', hour: 9, minute: 10 }, 'summer time');
  assert.deepEqual(etSlot(new Date('2026-12-01T20:00:00Z')), { day: '2026-12-01', hour: 15, minute: 0 });
});
