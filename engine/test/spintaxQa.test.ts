// Spintax + spam QA in the engine (Alex 2026-12-09): spam words reworded, pass rule, subject labels, n8n parity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectedRows, fixSubject, hasVariantLabel, passes, prepareRow, sequenceFieldsFor, sourceEmails, spinQuality } from '../src/campaign/spintaxQa.js';
import { parseSpamAnswer } from '../src/providers/emailguard.js';
import { qaVariant } from '../src/stages/campaignSpintax.js';
import { spintaxPress, AP } from '../src/campaign/approvedPrepare.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';
import { engineSpintaxOn, loadConfig } from '../src/config.js';

test('no fixed word swaps: the copy reaches EmailGuard as written (the AI rewords flagged words in context)', () => {
  const row = { step: 1, variant: 'A', subject: 'quick idea', body: 'We got their site, ads and email working together.', approvedSubject: 'quick idea', approvedBody: 'We got their site, ads and email working together.' };
  assert.equal(prepareRow(row).body, 'We got their site, ads and email working together.');
});

test('pass rule: score ≤ 2 (isSpam false) any time; the last check passes at ≤ 3; spintax must be valid', () => {
  const ok = { spintaxValid: true };
  assert.equal(passes({ ok: true, isSpam: false, score: 2, words: [] }, ok, 1), true);
  assert.equal(passes({ ok: true, isSpam: true, score: 3, words: ['ad'] }, ok, 1), false);
  assert.equal(passes({ ok: true, isSpam: true, score: 3, words: ['ad'] }, ok, 6), true, 'after the 5 rewrites, 3 passes');
  assert.equal(passes({ ok: true, isSpam: true, score: 4, words: [] }, ok, 6), false);
  assert.equal(passes({ ok: true, isSpam: false, score: 0, words: [] }, { spintaxValid: false }, 1), false);
  assert.equal(passes({ ok: false, isSpam: false, score: 0, words: [] }, ok, 6), false);
});

test('subject labels: "Variant 1: x Variant 2: y" is split per variant, never shipped', () => {
  assert.equal(hasVariantLabel('Variant 1: product page Variant 2: product page'), true);
  assert.deepEqual(fixSubject('Variant 1: product page Variant 2: your PDPs', 2), { subject: 'your PDPs', fixed: true });
  assert.deepEqual(fixSubject('quick question', 1), { subject: 'quick question', fixed: false });
  const e = expectedRows(sourceEmails([{ subject: 'Variant 1: a idea Variant 2: b idea', body: 'Variant 1\nHi {FIRST_NAME}, body one.\nVariant 2\nHi {FIRST_NAME}, body two.' }], [2]));
  assert.equal(e.get('1:A')?.approvedSubject, 'a idea');
  assert.equal(e.get('1:B')?.approvedSubject, 'b idea');
  assert.equal(e.get('1:B')?.approvedBody, 'Hi {FIRST_NAME}, body two.');
  const r = prepareRow({ step: 1, variant: 'B', subject: 'Variant 1: a Variant 2: b idea', body: 'x', approvedSubject: 'b idea', approvedBody: 'x' });
  assert.equal(r.subject, 'b idea');
  assert.match(spinQuality({ step: 1, variant: 'A', subject: 'Variant 1: a', body: 'x', approvedSubject: 'a', approvedBody: 'x' }).spintaxIssue, /review label/);
});

test('spintax checks (ported): numbers outside groups, merge tags kept, no nesting', () => {
  const base = { step: 1, variant: 'A', subject: 's', approvedSubject: 's', approvedBody: 'Hi {FIRST_NAME}, 10 minutes?' };
  assert.equal(spinQuality({ ...base, body: '{Hi|Hey} {FIRST_NAME}, 10 minutes {to chat|for a call}?' }).spintaxValid, true);
  assert.match(spinQuality({ ...base, body: 'Hi {FIRST_NAME}, {10|15} minutes?' }).spintaxIssue, /numbers/);
  assert.match(spinQuality({ ...base, body: 'Hi there, 10 minutes?' }).spintaxIssue, /Merge tags/);
  assert.match(spinQuality({ ...base, body: 'Hi {FIRST_NAME}, {a|{b|c}} 10 minutes?' }).spintaxIssue, /nested|Malformed|empty/);
});

test('the sequence fields are the ones n8n wrote (plus the name Build reads first)', () => {
  const f = sequenceFieldsFor(1, 'A', 'subj', 'body');
  assert.equal(f[CAMPAIGN_FIELDS['Campaign Email 1 Subject Version 1']], 'subj');
  assert.equal(f[CAMPAIGN_FIELDS['Campaign Body 1 Version 1']], 'body');
  const b = sequenceFieldsFor(1, 'B', 's2', 'b2');
  assert.equal(b[CAMPAIGN_FIELDS['Campaign Subject 1 Version 2']], 's2');
  assert.equal(b[CAMPAIGN_FIELDS['Campaign Body 1 Version 2']], 'b2');
  const t = sequenceFieldsFor(2, 'A', 's', 'b');
  assert.equal(t[CAMPAIGN_FIELDS['Campaign Email 2 Subject']], 's');
  assert.equal(t[CAMPAIGN_FIELDS['Campaign Body 2 Version 1']], 'b');
});

test('EmailGuard answer is read wherever its fields sit; no score = not ok', () => {
  assert.deepEqual(parseSpamAnswer({ data: { message: { is_spam: false, spam_score: 1, spam_words: ['free'] } } }), { ok: true, isSpam: false, score: 1, words: ['free'] });
  assert.deepEqual(parseSpamAnswer({ data: { is_spam: true, spam_score: 4, comma_separated_spam_words: 'ad,click' } }), { ok: true, isSpam: true, score: 4, words: ['ad', 'click'] });
  assert.equal(parseSpamAnswer({}).ok, false);
});

test('one variant: a fail gets a rewrite; 3 passes at the last check; above that the cleanest version is kept', async () => {
  const row = { step: 1, variant: 'A', subject: 'quick idea', body: 'Hi {FIRST_NAME}, {see|look at} the page.', approvedSubject: 'quick idea', approvedBody: 'Hi {FIRST_NAME}, see the page.' };
  const ok = await qaVariant(row, { generate: async () => ({ variants: [] }), repair: async (r) => ({ subject: r.subject, body: r.body }) },
    { spamCheck: async () => ({ ok: true, isSpam: false, score: 0, words: [] }) });
  assert.equal(ok.passed, true); assert.equal(ok.settled, undefined);
  let n = 0; let repairs = 0;
  const late = await qaVariant(row, { generate: async () => ({ variants: [] }), repair: async (r) => { repairs++; return { subject: r.subject, body: r.body }; } },
    { spamCheck: async () => { n++; return { ok: true, isSpam: true, score: 3, words: ['x'] }; } });
  assert.equal(late.passed, true); assert.equal(n, 6); assert.equal(repairs, 5);
  // Scores 6,5,4,7,6,5: the version scored 4 (third check) is kept, never a stop.
  const scores = [6, 5, 4, 7, 6, 5]; let i = 0; let k = 0;
  const kept = await qaVariant(row, { generate: async () => ({ variants: [] }), repair: async (r) => ({ subject: r.subject, body: `Hi {FIRST_NAME}, {see|look at} the page ${++k}.` }) },
    { spamCheck: async () => ({ ok: true, isSpam: true, score: scores[i++], words: ['x'] }) });
  assert.equal(kept.passed, true); assert.equal(kept.settled, 'cleanest'); assert.equal(kept.spam.score, 4);
  assert.match(kept.row.body, /page 2\./);
});

test('the press: engine path queues "Create Spintax" and leaves create_spintax off; ENGINE_SPINTAX=off keeps n8n', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const e = spintaxPress({}, now, true);
  assert.equal(e[AP.createSpintax], false); assert.equal(e[AP.engineAction], 'Create Spintax'); assert.equal(e[AP.runsOnEngine], true);
  const o = spintaxPress({}, now, false);
  assert.equal(o[AP.createSpintax], true); assert.equal(o[AP.engineAction], undefined);
  assert.equal(engineSpintaxOn({ EMAILGUARD_API_KEY: 'k' }), true); assert.equal(engineSpintaxOn({ ENGINE_SPINTAX: 'off', EMAILGUARD_API_KEY: 'k' }), false);
  assert.equal(engineSpintaxOn({}), false, 'no EmailGuard key: the n8n path stays');
  assert.ok(loadConfig({ ...process.env, ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://u:p@localhost/x', LIVE_STAGES: '', EMAILGUARD_API_KEY: 'k' }).liveStages.includes('campaign.spintax'));
});
