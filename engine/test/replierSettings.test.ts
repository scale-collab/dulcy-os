// AI replier settings (HQ → Clients → <client> → AI replier, #/clients/<id>/replier): every setting on that page is
// honoured by Echo's drafting / sending path. Each test goes the real way: the value as the page saves it (checked by
// mergeValues, written by field ID with fieldsOfValues) → read back by name the way Echo reads it (echoSettingsOf =
// agents/settings.ts parseSettings) → the function Echo's drafting (sean.ts / followups.ts) or the reply sender
// (replies.ts) calls. Pure; nothing is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SF, echoSettingsOf, fieldsOfValues, mergeValues, valuesOf, withNudgeSync, type ReplierValues } from '../src/hq/replier.js';
import { autoSendDecision, blockedBy, extraTypeOn, inOfficeHours, settingsBlock, typeAllowed } from '../src/agents/settings.js';
import { bookingFor } from '../src/agents/sean.js';
import { workspaceCopies } from '../src/agents/replies.js';
import { allSteps } from '../src/agents/followupPlan.js';

/** A row as Atlas's new-client setup writes it (safe defaults), with this test's changes on top. */
const BASE: ReplierValues = {
  enabled: true, handoff: 'Disabled', replyTypes: [], defaultMode: 'Approval Required', oooMode: 'Approval Required', minConfidence: 90, maxAuto: 3,
  alwaysReview: ['Cost Objection'], nudge: false, tone: 'Professional', length: 'Brief', firstName: 'Sam', lastName: 'Lee', companyName: 'Acme Roofing',
  companyUrl: 'https://acmeroofing.com', context: '', followupInstructions: '', calendarLink: '', timezone: 'America/New_York', officeStart: '09:00', officeEnd: '17:00',
  noWeekends: true, noHolidays: true,
};
/** Save `over` the way HQ does (validated), then read it the way Echo does. */
function saved(over: Partial<ReplierValues>, extra: Record<string, unknown> = {}) {
  const m = mergeValues(over, BASE);
  if ('error' in m) throw new Error(m.error);
  return echoSettingsOf({ ...fieldsOfValues(m.values), ...extra });
}
const draft = (o: Record<string, unknown> = {}) => ({ action: 'reply', intent: 'Interested', confidence: 95, draft: 'Hi Jo, does Tue 2pm ET work?', ...o });
const TUE_10AM_ET = new Date('2026-12-01T15:00:00Z'), SAT_10AM_ET = new Date('2026-11-28T15:00:00Z'), XMAS_10AM_ET = new Date('2026-12-25T15:00:00Z');

test('AI replier on (Enabled): off = Echo drafts nothing for the client', () => {
  assert.match(blockedBy(saved({ enabled: false }), { weReplied: false }), /switched off/);
  assert.equal(blockedBy(saved({ enabled: true }), { weReplied: false }), '');
  assert.equal(autoSendDecision(saved({ enabled: false, defaultMode: 'Autopilot' }), draft(), 0).auto, false);
});

test('Who answers replies (Reply Handoff Mode): Dulcy / the client after our first reply / the client always', () => {
  assert.equal(blockedBy(saved({ handoff: 'Disabled' }), { weReplied: true }), '');
  assert.equal(blockedBy(saved({ handoff: 'After First Agent Reply' }), { weReplied: false }), '', 'our first reply is still Echo\'s');
  assert.match(blockedBy(saved({ handoff: 'After First Agent Reply' }), { weReplied: true }), /takes over after our first reply/);
  assert.match(blockedBy(saved({ handoff: 'All Replies' }), { weReplied: false }), /answers its own replies/);
});

test('Reply types Echo answers (Enabled Reply Types): only the ticked ones; none ticked = every type but out-of-office / not interested', () => {
  const s = saved({ replyTypes: ['Interested', 'Meeting Request'] });
  assert.equal(typeAllowed(s, 'Interested'), true);
  assert.equal(typeAllowed(s, 'Info Request'), false, 'unticked type: the draft becomes a skip');
  assert.match(settingsBlock(s, 'reply'), /Only these reply types get an answer: Interested, Meeting Request/);
  const none = saved({ replyTypes: [] });
  assert.equal(typeAllowed(none, 'Info Request'), true);
  assert.equal(extraTypeOn(none, 'Out of Office'), false);
  assert.equal(extraTypeOn(none, 'Not Interested'), false);
  assert.equal(extraTypeOn(saved({ replyTypes: ['Interested', 'Out of Office'] }), 'Out of Office'), true, 'ticking it turns out-of-office answers on');
});

test('Send mode (Default Mode): Approval Required never sends by itself; Autopilot does (engine switch on)', () => {
  assert.equal(autoSendDecision(saved({ defaultMode: 'Approval Required' }), draft(), 0).auto, false);
  assert.equal(autoSendDecision(saved({ defaultMode: 'Autopilot' }), draft(), 0).auto, true);
  assert.equal(autoSendDecision(saved({ defaultMode: 'Autopilot' }), draft(), 0, false).auto, false, 'SEAN_AUTO_SEND=off wins');
});

test('How sure Echo must be (Minimum Auto Confidence): only for "sends when sure enough"', () => {
  const s = saved({ defaultMode: 'Auto High Confidence', minConfidence: 95 });
  assert.equal(s.minConfidence, 0.95);
  assert.equal(autoSendDecision(s, draft({ confidence: 94 }), 0).auto, false);
  assert.equal(autoSendDecision(s, draft({ confidence: 96 }), 0).auto, true);
});

test('Most automatic replies per conversation (Max Automatic Replies): then a person answers', () => {
  const s = saved({ defaultMode: 'Autopilot', maxAuto: 2 });
  assert.equal(autoSendDecision(s, draft(), 1).auto, true);
  assert.match(autoSendDecision(s, draft(), 2).why, /already 2 automatic replies on this thread \(max 2\)/);
  assert.equal(autoSendDecision(saved({ defaultMode: 'Autopilot', maxAuto: 0 }), draft(), 0).auto, false, '0 = never by itself');
});

test('Always wait for a person (Always Require Human Review): those types wait whatever the send mode', () => {
  const s = saved({ defaultMode: 'Autopilot', alwaysReview: ['Cost Objection', 'Interested'] });
  assert.match(autoSendDecision(s, draft({ intent: 'Interested' }), 0).why, /Always Require Human Review/);
  assert.equal(autoSendDecision(s, draft({ intent: 'Meeting Request' }), 0).auto, true);
});

test('Out-of-office replies (OOO Mode): Auto Send answers them and sends by itself; else they wait for an OK', () => {
  const auto = saved({ oooMode: 'Auto Send' });
  assert.equal(extraTypeOn(auto, 'Out of Office'), true);
  assert.equal(autoSendDecision(auto, draft({ intent: 'Out of Office' }), 0).auto, true);
  assert.equal(autoSendDecision(auto, draft({ intent: 'Interested' }), 0).auto, false, 'only out-of-office');
  assert.equal(autoSendDecision(saved({ oooMode: 'Approval Required', replyTypes: ['Out of Office'] }), draft({ intent: 'Out of Office' }), 0).auto, false);
});

test('Courtesy reply to "not interested" (Not Interested Nudge): on = one polite answer, off = no reply; off in HQ also clears the old JSON switch', () => {
  assert.equal(extraTypeOn(saved({ nudge: true }), 'Not Interested'), true);
  assert.match(settingsBlock(saved({ nudge: true }), 'reply'), /"Not Interested" replies: send one courtesy reply/);
  assert.equal(extraTypeOn(saved({ nudge: false }), 'Not Interested'), false);
  assert.match(settingsBlock(saved({ nudge: false }), 'reply'), /"Not Interested" replies: no reply/);
  // Was shown but not honoured: the old Inbox Manager kept the switch in Response Settings JSON too, and Echo reads either.
  const row = { ...fieldsOfValues({ ...BASE, nudge: false }), [SF.response]: JSON.stringify({ notInterestedEnabled: true, notInterestedInstructions: 'Be kind', templates: { Interested: 'Hi' } }) };
  assert.equal(valuesOf(row).nudge, true, 'the page now shows what Echo really does');
  const write = withNudgeSync({ [SF.nudge]: false }, row);
  const after = echoSettingsOf({ ...row, ...write });
  assert.equal(extraTypeOn(after, 'Not Interested'), false, 'switching it off in HQ really switches it off');
  assert.deepEqual(JSON.parse(String(write[SF.response])), { notInterestedEnabled: false, notInterestedInstructions: 'Be kind', templates: { Interested: 'Hi' } }, 'the rest of that JSON is kept');
  assert.deepEqual(withNudgeSync({ [SF.nudge]: true }, row), { [SF.nudge]: true }, 'switching it on writes only the checkbox');
});

test('Tone and Length (Response Tone / Response Length): in Echo\'s prompt for this client', () => {
  const b = settingsBlock(saved({ tone: 'Warm', length: 'Very Brief' }), 'reply');
  assert.match(b, /- Tone: Warm\./);
  assert.match(b, /- Length: 1 to 2 sentences, under 35 words\./);
  assert.doesNotMatch(settingsBlock(saved({ tone: '', length: '' }), 'reply'), /Tone:|Length:/, 'not set = Echo\'s general style');
});

test('Signs as / Company / Website (Agent First + Last Name, Company Name, Company URL)', () => {
  assert.match(settingsBlock(saved({}), 'reply'), /- You write as Sam Lee of Acme Roofing \(https:\/\/acmeroofing\.com\)\./);
  // Was shown but not honoured: with nobody named to sign, the company never reached Echo. Fixed 2026-11-29.
  assert.match(settingsBlock(saved({ firstName: '', lastName: '' }), 'reply'), /- You write for Acme Roofing \(https:\/\/acmeroofing\.com\)\./);
});

test('Instructions for this client (Company Context Override) and Follow-up instructions', () => {
  const s = saved({ context: 'Never quote prices.', followupInstructions: 'Mention the free audit once.' });
  assert.match(settingsBlock(s, 'reply'), /## Inbox manager instructions for this client\nNever quote prices\./);
  assert.doesNotMatch(settingsBlock(s, 'reply'), /free audit/, 'follow-up rules stay out of first replies');
  assert.match(settingsBlock(s, 'followup'), /## Follow-up instructions for this client\nMention the free audit once\./);
});

test('Booking link (Calendar Link): what Echo offers when no open time can be read', async () => {
  const b = await bookingFor({ calendarUrl: '', calendarReaderToken: undefined } as any, saved({ calendarLink: 'https://cal.com/acme/30' }), 'recWS000000000001');
  assert.equal(b.link, 'https://cal.com/acme/30');
  assert.equal(b.tz, 'America/New_York', 'times are shown in the client\'s time zone');
});

test('Office hours: Timezone, Office start / end: automatic sends go out only inside them', () => {
  const o = saved({}).office;
  assert.equal(inOfficeHours(o, TUE_10AM_ET), true);
  assert.equal(inOfficeHours(saved({ officeStart: '11:00' }).office, TUE_10AM_ET), false);
  assert.equal(inOfficeHours(saved({ officeEnd: '09:30' }).office, TUE_10AM_ET), false);
  assert.equal(inOfficeHours(saved({ timezone: 'America/Los_Angeles' }).office, TUE_10AM_ET), false, '7 AM in Los Angeles');
});

test('Skip weekends / Skip US holidays (Exclude Weekends / Exclude US Holidays)', () => {
  assert.equal(inOfficeHours(saved({ noWeekends: true }).office, SAT_10AM_ET), false);
  assert.equal(inOfficeHours(saved({ noWeekends: false }).office, SAT_10AM_ET), true);
  assert.equal(inOfficeHours(saved({ noHolidays: true }).office, XMAS_10AM_ET), false);
  assert.equal(inOfficeHours(saved({ noHolidays: false }).office, XMAS_10AM_ET), true);
});

test('read-only on the page (set in Airtable): routing groups, CC / BCC, follow-up plan are what Echo and the sender use', () => {
  const s = saved({ defaultMode: 'Autopilot' }, { [SF.routing]: JSON.stringify({ groups: [{ intents: ['Referred'], mode: 'Do Not Reply' }, { intents: ['Interested'], mode: 'Approval Required' }] }) });
  assert.equal(typeAllowed(s, 'Referred'), false, 'Do Not Reply group');
  assert.equal(autoSendDecision(s, draft({ intent: 'Interested' }), 0).auto, false, 'a type\'s own group wins over the send mode');
  assert.deepEqual(workspaceCopies(JSON.stringify({ ccEnabled: true, cc: 'boss@acme.com' }), 'Interested'), { cc: ['boss@acme.com'], bcc: [] });
  const plan = saved({}, { [SF.plan]: JSON.stringify({ enabled: true, steps: [{ delay: 2, unit: 'days', message: 'Pick up the question' }, { delay: 1, unit: 'weeks', message: 'One new point' }] }) }).plan;
  assert.deepEqual(plan.steps.map((x) => x.delayDays), [2, 7]);
  assert.ok(allSteps(plan).length >= 2);
});

test('follow-up steps set in hours wait hours, not days (2026-12-01 fix)', async () => {
  const { parsePlan, dueAfter } = await import('../src/agents/followupPlan.js');
  const p = parsePlan(JSON.stringify({ enabled: true, skipWeekends: true, steps: [{ delay: 4, unit: 'hours', message: 'nudge' }, { delay: 2, unit: 'weeks', message: 'later' }] }));
  assert.equal(p.steps[0].delayDays, 4 / 24);
  assert.equal(p.steps[1].delayDays, 14);
  const from = new Date('2026-12-01T10:00:00Z');
  assert.equal(dueAfter(from, p.steps[0].delayDays, true), '2026-12-01T14:00:00.000Z');
});
