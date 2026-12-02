// AI replier settings, RevReply style (Alex 2026-11-30: the page "should replicate RevReply as close as possible
// and/or what I had before [in Airtable]. None of it worked because GPT couldn't get it to work."). One choice per
// reply type (Auto-send / Draft for approval / Skip), example replies, approved links: each saved the way the page
// saves it (planSave → the old Airtable fields) and read back the way Echo reads it (echoSettingsOf → the functions
// sean.ts / followups.ts / replies.ts call). The page's own view of the row (categoriesOf) must equal what was chosen.
// The rest of the page's settings are covered one by one in replierSettings.test.ts. Pure; fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SF, categoriesOf, echoSettingsOf, fieldsOfValues, planSave, type Category, type ReplierValues } from '../src/hq/replier.js';
import { autoSendDecision, extraTypeOn, settingsBlock, typeAllowed } from '../src/agents/settings.js';
import { bookingFor } from '../src/agents/sean.js';

const BASE: ReplierValues = {
  enabled: true, handoff: 'Disabled', replyTypes: [], defaultMode: 'Approval Required', oooMode: 'Approval Required', minConfidence: 90, maxAuto: 3,
  alwaysReview: ['Cost Objection'], nudge: false, tone: 'Professional', length: 'Brief', firstName: 'Sam', lastName: 'Lee', companyName: 'Acme Roofing',
  companyUrl: 'https://acmeroofing.com', context: '', followupInstructions: '', calendarLink: '', timezone: 'America/New_York', officeStart: '09:00', officeEnd: '17:00',
  noWeekends: true, noHolidays: true,
};
/** A row as the old Airtable Reply Agent settings hold it: JSON fields with keys the page must keep. */
const ROW = () => ({ ...fieldsOfValues(BASE), [SF.routing]: JSON.stringify({ alertOwner: 'Inbox manager', alertOwnerName: 'Josh', sameDayAlerts: true }),
  [SF.response]: JSON.stringify({ notInterestedEnabled: false, notInterestedInstructions: 'Be kind', aggressiveness: 1, templates: {} }),
  [SF.knowledge]: JSON.stringify({ enabled: true, assets: [], sourcePolicy: { documents: true } }) });
function apply(row: Record<string, unknown>, values: unknown, extras: unknown) {
  const r = planSave(values, extras, row);
  if ('error' in r) throw new Error(r.error);
  return { row: { ...row, ...r.fields }, changes: r.changes };
}
const draft = (o: Record<string, unknown> = {}) => ({ action: 'reply', intent: 'Interested', confidence: 95, draft: 'Hi Jo, does Tue 2pm ET work?', ...o });

test('Each reply type: Auto-send / Draft for approval / Skip is exactly what Echo then does', () => {
  const want: Record<string, Category> = { Interested: 'auto', 'Info Request': 'draft', 'Meeting Request': 'auto', 'Cost Objection': 'draft', 'Process Objection': 'skip',
    'Not Interested': 'draft', 'Out of Office': 'auto', 'Check Back Later': 'skip', Referred: 'draft', 'Wrong Person': 'skip' };
  const { row, changes } = apply(ROW(), {}, { categories: want });
  assert.deepEqual(categoriesOf(row), want, 'the page shows what Echo does, and it is what was chosen');
  const s = echoSettingsOf(row);
  // Auto-send: answered, and sent by itself when Echo is sure enough (only then).
  assert.equal(typeAllowed(s, 'Interested'), true);
  assert.equal(autoSendDecision(s, draft({ intent: 'Interested', confidence: 95 }), 0).auto, true);
  assert.equal(autoSendDecision(s, draft({ intent: 'Interested', confidence: 80 }), 0).auto, false, 'under the 90% bar it waits');
  // Draft for approval: answered, never sent by itself.
  assert.equal(typeAllowed(s, 'Info Request'), true);
  assert.match(autoSendDecision(s, draft({ intent: 'Info Request', confidence: 100 }), 0).why, /Always Require Human Review/);
  // Skip: no draft at all.
  assert.equal(typeAllowed(s, 'Process Objection'), false);
  assert.equal(typeAllowed(s, 'Wrong Person'), false);
  // Not interested on Draft = the courtesy reply is drafted and waits; Out of office on Auto = answered and sent.
  assert.equal(extraTypeOn(s, 'Not Interested'), true);
  assert.equal(autoSendDecision(s, draft({ intent: 'Not Interested' }), 0).auto, false);
  assert.equal(extraTypeOn(s, 'Out of Office'), true);
  assert.equal(autoSendDecision(s, draft({ intent: 'Out of Office' }), 0).auto, true);
  // The other keys of the old Routing Settings JSON (Josh as the alert owner) are kept.
  assert.equal(JSON.parse(String(row[SF.routing])).alertOwnerName, 'Josh');
  assert.ok(changes.some((c) => c.field === 'Reply type: Interested' && c.to === 'Auto-send'), 'logged per type');
  assert.ok(!changes.some((c) => c.field === 'Enabled Reply Types'), 'the derived fields are not logged twice');
});

test('Skip on every type stays skip (an empty "Enabled Reply Types" would otherwise mean "all")', () => {
  const all = Object.fromEntries(Object.keys(categoriesOf(ROW())).map((t) => [t, 'skip'])) as Record<string, Category>;
  const { row } = apply(ROW(), {}, { categories: all });
  const s = echoSettingsOf(row);
  for (const t of ['Interested', 'Info Request', 'Referred']) assert.equal(typeAllowed(s, t), false, t);
  assert.equal(extraTypeOn(s, 'Not Interested'), false); assert.equal(extraTypeOn(s, 'Out of Office'), false);
  assert.deepEqual(categoriesOf(row), all);
  const back = apply(row, {}, { categories: { Interested: 'draft' } }).row;
  assert.equal(typeAllowed(echoSettingsOf(back), 'Interested'), true, 'switching one back on works');
  assert.equal(typeAllowed(echoSettingsOf(back), 'Info Request'), false, 'the others stay off');
});

test('An old row (no routing groups, Default Mode Approval Required) reads as Draft for every answered type', () => {
  const c = categoriesOf({ ...ROW(), [SF.replyTypes]: ['Interested', 'Meeting Request'] });
  assert.equal(c.Interested, 'draft'); assert.equal(c['Meeting Request'], 'draft'); assert.equal(c['Info Request'], 'skip');
  assert.equal(c['Not Interested'], 'skip');
  // Out of office / check back later: the choice is for the one later message, Draft unless a group says Skip (Alex 2026-12-02).
  assert.equal(c['Out of Office'], 'draft'); assert.equal(c['Check Back Later'], 'draft');
  assert.equal(categoriesOf({ ...ROW(), [SF.defaultMode]: 'Autopilot' }).Interested, 'auto', 'Autopilot reads as Auto-send');
});

test('Example replies (Response Settings JSON templates): Echo starts from them; the old JSON keys are kept', () => {
  const { row } = apply(ROW(), {}, { templates: { Interested: 'Hi {{first_name}}, glad to hear it. Does Tue or Wed work?' } });
  assert.match(settingsBlock(echoSettingsOf(row), 'reply'), /Templates to start from, by reply type[^]*- Interested: Hi \{\{first_name\}\}, glad to hear it/);
  const j = JSON.parse(String(row[SF.response]));
  assert.equal(j.aggressiveness, 1); assert.equal(j.notInterestedInstructions, 'Be kind');
  const off = apply(row, {}, { templates: {} }).row;
  assert.doesNotMatch(settingsBlock(echoSettingsOf(off), 'reply'), /Templates to start from/, 'removing it removes it from Echo');
  // An example reply and switching "not interested" to Skip in one save: both land in the same JSON.
  const both = apply({ ...ROW(), [SF.response]: JSON.stringify({ notInterestedEnabled: true, templates: {} }), [SF.nudge]: true }, {}, { templates: { Referred: 'Thanks, I will reach out to them.' }, categories: { 'Not Interested': 'skip' } }).row;
  assert.equal(extraTypeOn(echoSettingsOf(both), 'Not Interested'), false);
  assert.equal(echoSettingsOf(both).templates.Referred, 'Thanks, I will reach out to them.');
  assert.ok('error' in planSave({}, { templates: { Nope: 'x' } }, ROW()));
});

test('Approved links (Knowledge Base JSON assets): the only links Echo may share', () => {
  const { row } = apply(ROW(), {}, { assets: [{ description: 'Roofing case study', url: 'https://acme.example/case' }, { description: '', url: '' }] });
  assert.match(settingsBlock(echoSettingsOf(row), 'reply'), /Approved links you may share[^]*- Roofing case study: https:\/\/acme\.example\/case/);
  assert.deepEqual(JSON.parse(String(row[SF.knowledge])).sourcePolicy, { documents: true }, 'the rest of that JSON is kept');
  assert.match(String((planSave({}, { assets: [{ description: 'x', url: 'acme.example' }] }, ROW()) as { error: string }).error), /must start with https/);
});

test('Instructions and FAQ, tone, length, writes-as, booking link: saved from the page and read by Echo', async () => {
  const { row } = apply(ROW(), { context: 'FAQ: setup takes 2 weeks.', tone: 'Direct', length: 'Brief', firstName: 'Josh', calendarLink: 'https://cal.com/acme/15' }, undefined);
  const s = echoSettingsOf(row);
  const b = settingsBlock(s, 'reply');
  assert.match(b, /FAQ: setup takes 2 weeks\./); assert.match(b, /- Tone: Direct\./); assert.match(b, /- Length: under 60 words\./); assert.match(b, /You write as Josh Lee/);
  assert.equal((await bookingFor({ calendarUrl: '', calendarReaderToken: undefined } as any, s, 'recWS000000000001')).link, 'https://cal.com/acme/15');
});
