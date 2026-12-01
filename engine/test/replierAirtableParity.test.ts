// Alex 2026-12-01: the HQ AI replier page must match his Airtable "Dulcy Reply Agent" setup exactly; Inbox tags use
// the five Airtable reply classifications; Clients KPIs: self-reply clients on interested leads, Dulcy Free
// Campaigns without a KPI, Dulcy's own 30-40 target. Pure; fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SF, categoriesOf, echoSettingsOf, extrasOf, fieldsOfValues, planSave, type ReplierValues } from '../src/hq/replier.js';
import { formatMeetingTime } from '../src/hq/replierMore.js';
import { settingsBlock } from '../src/agents/settings.js';
import { classOf, CLASS_NAMES } from '../src/agents/replyClasses.js';
import { priorityLabelOf } from '../src/hq/inboxSummary.js';
import { onboardingBlock, onboardingKnowledgeOf } from '../src/agents/onboardingKnowledge.js';
import { buildClients, freeHealth, selfReplyHealth, type ClientsSource } from '../src/hq/clients.js';
import { kpiTargetsFrom } from '../src/config.js';

const BASE: ReplierValues = {
  enabled: true, handoff: 'Disabled', replyTypes: [], defaultMode: 'Approval Required', oooMode: 'Approval Required', minConfidence: 90, maxAuto: 3,
  alwaysReview: [], nudge: false, tone: 'Warm', length: 'Brief', firstName: 'Sam', lastName: 'Lee', companyName: 'Acme Roofing',
  companyUrl: 'https://acmeroofing.com', context: '', followupInstructions: '', calendarLink: 'https://cal.example.com/sam', timezone: 'America/New_York', officeStart: '09:00', officeEnd: '17:00',
  noWeekends: true, noHolidays: true,
};
/** A row the way the Airtable custom element saves it (keys HQ must keep). */
const ROW = () => ({
  ...fieldsOfValues(BASE),
  [SF.routing]: JSON.stringify({ groups: [
    { name: 'Interested replies', intents: ['Interested', 'Info Request', 'Cost Objection', 'Process Objection'], mode: 'Approval Required' },
    { name: 'Meeting requests', intents: ['Meeting Request'], mode: 'Approval Required' },
    { name: 'Follow-up later', intents: ['Out of Office', 'Check Back Later'], mode: 'Approval Required' },
    { name: 'Soft no', intents: ['Not Interested', 'Wrong Person'], mode: 'Approval Required' },
    { name: 'Delegated', intents: ['Referred'], mode: 'Approval Required' },
    { name: 'Never reply', intents: ['Unsubscribe', 'Hostile'], mode: 'Do Not Reply' },
  ], sameDayAlerts: true, alertOwner: 'Inbox manager', alertOwnerResolvedLabel: 'Inbox manager', alertOwnerName: 'Josh', alertOwnerSlackId: 'U000', roundRobin: false, roundRobinOwners: [] }),
  [SF.calJson]: JSON.stringify({ activeCalendars: ['primary'], connectionStatus: 'connected', disableTimes: false, disableLinks: false, duration: 30 }),
  [SF.ccBcc]: JSON.stringify({ ccEnabled: false, cc: [], bccEnabled: false, bcc: [], bccEvents: ['Meeting Request'], autoDeactivateGeneration: 0, autoDeactivateSend: 3 }),
  [SF.response]: JSON.stringify({ notInterestedEnabled: false, notInterestedMode: 'Dynamic AI', notInterestedInstructions: 'Be kind', aggressiveness: 1, templates: {}, adaptiveTemplates: true, delegatedEnabled: true, newDelegatedEmail: true, disableDelegatedOOO: true }),
  [SF.plan]: JSON.stringify({ enabled: true, skipWeekends: true, skipHolidays: true, ignoreCalendar: false, steps: [{ delay: 1, unit: 'days', calendar: false, slots: false, message: 'First' }] }),
  [SF.objective]: JSON.stringify({ goal: 'Schedule a Meeting', customGoal: '', dncEnabled: false, dncColumn: 'STOP_RESPONSE', language: 'English' }),
  [SF.knowledge]: JSON.stringify({ enabled: true, assets: [{ description: 'Case study', url: 'https://acme.example/case' }], sourcePolicy: { documents: true } }),
});
function apply(row: Record<string, unknown>, values: unknown, extras: unknown) {
  const r = planSave(values, extras, row);
  if ('error' in r) throw new Error(r.error);
  return { row: { ...row, ...r.fields }, fields: r.fields, changes: r.changes };
}
const J = (row: Record<string, unknown>, fid: string) => JSON.parse(String(row[fid]));

test('every Airtable replier control reads from and writes to the same JSON keys, other keys kept', () => {
  const x = extrasOf(ROW());
  assert.equal(x.sameDay.alertOwner, 'Inbox manager');
  assert.equal(x.followups.steps.length, 1);
  const { row, fields, changes } = apply(ROW(), {}, {
    calendar: { ...x.calendar, disableTimes: true, disableLinks: true, autoBookProspectLink: true, bookingOnBehalfName: 'Pat Doe', bookingOnBehalfTitle: 'Head of Sales', customFormat: true, day: 'Full', date: 'Month D', joiner: 'at', ampm: 'Uppercase', timezoneStyle: 'None', omitZero: true },
    sameDay: { sameDayAlerts: false, alertOwner: 'Josh' },
    limits: { autoDeactivateGeneration: 4 },
    followups: { enabled: true, skipWeekends: false, skipHolidays: false, steps: [{ delay: 6, unit: 'hours', calendar: true, slots: true, message: 'Quick nudge' }, { delay: 3, unit: 'days', calendar: false, slots: false, message: 'Close' }] },
    notInterested: { mode: 'Template', instructions: 'Ask for feedback once', aggressiveness: 2, finalCourtesyNudge: true },
    copies: { ...x.copies, ccEnabled: true, cc: ['Boss@Acme.example'], ccScope: 'selected', ccTypes: ['Meeting Request'], delegatedEnabled: false, disableDelegatedOOO: false },
    objective: { goal: 'Other', customGoal: 'Book a free audit', language: 'Spanish' },
  });
  const cal = J(row, SF.calJson);
  assert.deepEqual([cal.disableTimes, cal.disableLinks, cal.autoBookProspectLink, cal.bookingOnBehalfName, cal.bookingOnBehalfTitle, cal.customFormat, cal.day, cal.date, cal.joiner, cal.ampm, cal.timezoneStyle, cal.omitZero],
    [true, true, true, 'Pat Doe', 'Head of Sales', true, 'Full', 'Month D', 'at', 'Uppercase', 'None', true]);
  assert.deepEqual([cal.activeCalendars, cal.connectionStatus, cal.duration], [['primary'], 'connected', 30], 'connection keys kept');
  const rt = J(row, SF.routing);
  assert.deepEqual([rt.sameDayAlerts, rt.alertOwner, rt.alertOwnerSlackId, rt.groups.length], [false, 'Josh', 'U000', 6]);
  const cc = J(row, SF.ccBcc);
  assert.deepEqual([cc.autoDeactivateGeneration, cc.ccEnabled, cc.cc, cc.ccScope, cc.ccTypes, cc.bccEvents, cc.autoDeactivateSend], [4, true, ['boss@acme.example'], 'selected', ['Meeting Request'], ['Meeting Request'], 3]);
  const resp = J(row, SF.response);
  assert.deepEqual([resp.notInterestedMode, resp.notInterestedInstructions, resp.aggressiveness, resp.finalCourtesyNudge, resp.delegatedEnabled, resp.disableDelegatedOOO, resp.newDelegatedEmail, resp.adaptiveTemplates],
    ['Template', 'Ask for feedback once', 2, true, false, false, true, true]);
  const plan = J(row, SF.plan);
  assert.deepEqual([plan.enabled, plan.skipWeekends, plan.skipHolidays, plan.steps.length, plan.steps[0].unit, plan.steps[0].slots, plan.ignoreCalendar], [true, false, false, 2, 'hours', true, false]);
  assert.equal(fields[SF.noWeekends], false, 'as in Airtable, the weekday switch also writes Exclude Weekends');
  assert.equal(fields[SF.noHolidays], false, 'and the holiday switch Exclude US Holidays');
  const ob = J(row, SF.objective);
  assert.deepEqual([ob.goal, ob.customGoal, ob.language, ob.dncColumn], ['Other', 'Book a free audit', 'Spanish', 'STOP_RESPONSE']);
  // Echo reads what was saved.
  const s = echoSettingsOf(row);
  assert.deepEqual([s.disableTimes, s.disableLinks, s.goal, s.language, s.notInterested.instructions], [true, true, 'Book a free audit', 'Spanish', 'Ask for feedback once']);
  assert.match(settingsBlock(s, 'reply'), /booked on behalf of Pat Doe, Head of Sales/);
  assert.match(settingsBlock(s, 'reply'), /Monday, October 12 at 1PM/);
  assert.ok(changes.some((c) => c.field === 'Same-day call instructions'));
  // The page reads its own save back.
  const back = extrasOf(row);
  assert.deepEqual(back.copies.cc, ['boss@acme.example']);
  assert.equal(back.limits.autoDeactivateGeneration, 4);
});

test('the Airtable save rules: bad input is refused in plain words', () => {
  const x = extrasOf(ROW());
  const err = (e: unknown) => { const r = planSave({}, e, ROW()); assert.ok('error' in r, JSON.stringify(e)); return (r as { error: string }).error; };
  assert.match(err({ followups: { ...x.followups, steps: [{ delay: 0, unit: 'days', calendar: false, slots: false, message: 'x' }] } }), /delay greater than zero/);
  assert.match(err({ followups: { ...x.followups, enabled: true, steps: [] } }), /Add a follow-up step/);
  assert.match(err({ copies: { ...x.copies, bccEnabled: true, bcc: [] } }), /at least one BCC/);
  assert.match(err({ copies: { ...x.copies, cc: ['not-an-email'] } }), /not an email/);
  assert.match(err({ objective: { goal: 'Other', customGoal: '', language: 'English' } }), /custom objective/);
  assert.match(err({ calendar: { ...x.calendar, joiner: '+' } }), /joiner/);
  assert.match(err({ limits: { autoDeactivateGeneration: -1 } }), /whole number/);
  assert.match(err({ sameDay: { roundRobin: true } }), /unknown setting/, 'round robin is not connected: never written');
  const bad = { ...ROW(), [SF.ccBcc]: '{oops' };
  const r = planSave({}, { limits: { autoDeactivateGeneration: 2 } }, bad);
  assert.ok('error' in r && /not valid JSON/.test(r.error), 'never overwrites JSON it cannot read');
});

test('reply controls keep Alex\'s five named classifications in Routing Settings JSON', () => {
  const cats = categoriesOf(ROW());
  assert.equal(cats.Interested, 'draft');
  const all = apply(ROW(), {}, { categories: { Interested: 'auto', 'Info Request': 'auto', 'Cost Objection': 'auto', 'Process Objection': 'auto', 'Wrong Person': 'skip', 'Not Interested': 'skip', 'Out of Office': 'draft' } }).row;
  const g = J(all, SF.routing).groups as { name: string; intents: string[]; mode: string }[];
  assert.deepEqual(g.map((x) => x.name), ['Interested replies', 'Meeting requests', 'Follow-up later', 'Soft no', 'Delegated', 'Never reply']);
  assert.equal(g[0].mode, 'Auto High Confidence');
  assert.equal(g[3].mode, 'Do Not Reply');
  assert.equal(categoriesOf(all).Interested, 'auto');
  // A group split by a per-type choice keeps its name on the bigger part.
  const mixed = J(apply(ROW(), {}, { categories: { 'Cost Objection': 'skip' } }).row, SF.routing).groups as { name: string; intents: string[]; mode: string }[];
  assert.deepEqual(mixed.filter((x) => x.name.startsWith('Interested replies')).map((x) => [x.name, x.mode]), [['Interested replies', 'Approval Required'], ['Interested replies (Skip)', 'Do Not Reply']]);
  // An old row with no named groups gets Airtable's five.
  const old = { ...ROW(), [SF.routing]: JSON.stringify({ alertOwner: 'Inbox manager' }) };
  const made = J(apply(old, {}, { categories: { Interested: 'skip' } }).row, SF.routing);
  assert.ok(CLASS_NAMES.every((n) => made.groups.some((x: { name: string }) => x.name.startsWith(n))));
  assert.equal(made.alertOwner, 'Inbox manager');
});

test('Not interested on in HQ also turns on the copy the Airtable page reads', () => {
  const { row } = apply(ROW(), {}, { categories: { 'Not Interested': 'draft' } });
  assert.equal(J(row, SF.response).notInterestedEnabled, true);
  assert.equal(row[SF.nudge], true);
});

test('meeting time format: the Airtable preview', () => {
  assert.equal(formatMeetingTime({ customFormat: true, day: 'Short', date: 'MM/DD', joiner: '@', ampm: 'Lowercase', timezoneStyle: 'Lowercase', omitZero: true }), 'Mon, 10/12 @ 1pm edt');
  assert.equal(formatMeetingTime({ customFormat: true, day: 'None', date: 'None', joiner: '@', ampm: 'Uppercase', timezoneStyle: 'None', omitZero: false }), '1:00PM');
});

test('Inbox category tags are the five Airtable classifications', () => {
  assert.equal(classOf('Interested'), 'Interested replies');
  assert.equal(classOf('Information Request'), 'Interested replies');
  assert.equal(classOf('wants to learn more'), 'Interested replies');
  assert.equal(classOf('Cost Objection'), 'Interested replies');
  assert.equal(classOf('Meeting Request'), 'Meeting requests');
  assert.equal(classOf('Out of Office'), 'Follow-up later');
  assert.equal(classOf('Not Interested'), 'Soft no');
  assert.equal(classOf('Wrong Person'), 'Soft no');
  assert.equal(classOf('Referred'), 'Delegated');
  assert.equal(classOf('Do Not Contact'), '');
  // The Inbox tag itself is the reply type again (Alex 2026-12-01): the five stay in the replier settings.
  assert.equal(priorityLabelOf({ priority: 1, intent: 'Meeting Request', kind: 'reply' }), 'Meeting request');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Referred', kind: 'reply' }), 'Referred');
  assert.equal(priorityLabelOf({ priority: 1, intent: 'Other', kind: 'reply' }), 'Meeting request', 'they agreed a time');
  assert.equal(priorityLabelOf({ priority: 4, intent: 'Do Not Contact', kind: 'reply' }), 'Unsubscribe');
});

test('onboarding answers: read only knowledge for Echo, pricing left out', () => {
  const k = onboardingKnowledgeOf('recONBOARD000001', { fld1AjmO7gSRAZTnw: 'Roof repair', fld75VfkhG2sJLtj2: ['Construction', 'Real estate'], fldhVMoa5gJ4fBhfB: '$5k per roof' });
  assert.equal(k.found, true);
  assert.match(k.text, /WHAT THE COMPANY SELLS\nWhat EXACTLY do you sell\? Roof repair/);
  assert.match(k.text, /Construction, Real estate/);
  assert.doesNotMatch(k.text, /\$5k/);
  assert.match(onboardingBlock(k), /never quote a price/);
  assert.equal(onboardingBlock(onboardingKnowledgeOf('', null)), '');
});

// ---------- Clients KPIs ----------
const NOW = new Date('2026-12-01T15:00:00.000Z');
const ws = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, fields: { Name: name, Status: 'Active', ID: id.slice(-2), 'Client Type': 'Paying Client', 'Client Start Date': '2026-06-01', ...extra } });
function source(): ClientsSource {
  const rows = [
    ws('recWSMJJ00000001', 'Brilliant Jewelers / MJJ Inc.', { 'Calls Booked KPI (Client)': 10 }),
    ws('recWSFREE0000002', 'Dulcy Free Campaigns', { 'Client Type': 'Internal' }),
    ws('recWSDULCY000003', 'Dulcy', { 'Client Type': 'Internal' }),
    ws('recWSACME0000004', 'Acme Roofing', { 'Calls Booked KPI (Client)': 10 }),
  ];
  const camp = (client: string) => ({ id: `recCAMP${client.slice(5, 14)}`, fields: { Name: 'C', Client: [client], 'Campaign Status': 'Active', 'Emails Sent': 1000, Interested: 5 } });
  const ov = (clientId: string, interested: number, meetings: number) => ({ period: 'Last 30 days', clientId, sent: 9000, replies: 100, interested, meetings, updatedAt: NOW.toISOString() });
  return {
    ws: rows as any, emails: [], campaigns: rows.map((r) => camp(r.id)) as any, waiting: [], decisions: [], plans: [], feedback: [], readAt: NOW.toISOString(),
    overview: [ov('01', 50, 0), ov('02', 3, 0), ov('03', 10, 12), ov('04', 20, 0)], selfReply: ['recWSMJJ00000001'],
  };
}

test('Clients KPIs: self-reply on interested leads, free campaigns without a KPI, Dulcy on its 30-40 target', () => {
  const t = kpiTargetsFrom({});
  assert.deepEqual(t, { dulcyMeetings: { min: 30, max: 40 }, selfReplyBookRate: 0.2 });
  assert.deepEqual(kpiTargetsFrom({ DULCY_MEETINGS_TARGET: '25-35', SELF_REPLY_BOOK_RATE: '0.25' }), { dulcyMeetings: { min: 25, max: 35 }, selfReplyBookRate: 0.25 });
  const rows = buildClients(source(), false, NOW, { targets: t });
  const by = (n: string) => rows.find((r) => r.name.startsWith(n))!;
  const mjj = by('Brilliant');
  assert.deepEqual([mjj.kpiMode, mjj.interestedTarget, mjj.kpiLine, mjj.selfReply], ['interested', 50, 'Interested leads: 50 of 50 target', true], '10 meetings / 20% = 50 interested');
  assert.equal(mjj.health, 'safe', '0 meetings booked, 50 interested: on target, never "needs attention" for meetings');
  assert.match(mjj.insight!.problem, /Interested leads: 50 of 50 target/);
  const free = by('Dulcy Free');
  assert.deepEqual([free.kpiMode, free.kpi, free.health, free.healthLabel], ['none', null, 'unknown', 'Free campaigns']);
  const dulcy = rows.find((r) => r.name === 'Dulcy')!;
  assert.deepEqual([dulcy.kpiMode, dulcy.kpi, dulcy.kpiLine], ['dulcy', 30, 'Target 30–40']);
  const acme = by('Acme');
  assert.deepEqual([acme.kpiMode, acme.health], ['meetings', 'attention'], 'a client Dulcy replies for is still judged on meetings');
  // Free campaigns are never "needs attention", even with nothing sending.
  assert.equal(freeHealth(0, 0, true).health, 'unknown');
  // A self-reply client with nothing sending is still flagged for that (not for meetings).
  const idle = selfReplyHealth({ active: true, kpi: 10, meetings30: 0, interested30: 0, sent30: 0, activeCampaigns: 0, startDate: '2026-06-01' }, 50, 0.2, NOW);
  assert.match(idle.insight!.problem, /Nothing is sending/);
});
