// Copy-change cards drawn like the copy card (Alex 2026-12-08: "any copy should just use the format of the normal
// campaign process card so I can cleanly read the script"): engine campaign/copyCard.ts + HQ cardText copyChangeView.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CC } from '../src/agents/scribe.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';
import { CAMPAIGNS_TABLE, beforeCopy, copyBlocksAfter, copyPreview, emailList, isCopyStep, refreshCopyChangeCards } from '../src/campaign/copyCard.js';
import { changeCardFields, stepLine, type ReadyStep } from '../src/agents/runChange.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';

const web: any = await import(new URL('../../../hq/web/src/cardText.ts', import.meta.url).href);
const REC = 'recO6sG2SxadKrylg';
const NAME = CAMPAIGN_FIELDS['Name'];
const T2 = CAMPAIGN_FIELDS['Thread Reply - Step 2'];
const current: Record<string, unknown> = {
  [NAME]: 'Human Marketing - Product Page Video',
  [CC.review[0].subject]: 'Variant 1: product page Variant 2: product page',
  [CC.review[0].body]: 'Variant 1\nHey {FIRST_NAME},\n\nOld opener.\n\nVariant 2\nHey {FIRST_NAME},\n\nOther opener.',
  [CC.review[1].body]: "Here's what the review would cover.\n\nOld line.",
  [T2]: true,
  [CC.review[2].subject]: 'quick one', [CC.review[2].body]: 'If someone else owns the site at {COMPANY}, happy to send it their way.',
};
const change = {
  [CC.review[0].body]: 'Variant 1\nHey {FIRST_NAME},\n\nNoticed {COMPANY} sells {HERO_PRODUCT} on Shopify.\n\nVariant 2\nHey {FIRST_NAME},\n\nOther opener.',
  [CAMPAIGN_FIELDS['Campaign Body 1 Version 1']]: 'Hey {FIRST_NAME},\n\nNoticed {COMPANY} sells {HERO_PRODUCT} on Shopify.',
};
const step = (fields: Record<string, unknown>): ReadyStep => ({ system: 'airtable', op: 'update', table: 'Campaigns', tableId: CAMPAIGNS_TABLE, record_id: REC, fields,
  names: Object.fromEntries(Object.keys(fields).map((k) => [k, k === CC.review[0].body ? 'Script Copy Email 1 (Review)' : k === CAMPAIGN_FIELDS['Campaign Body 1 Version 1'] ? 'Campaign Body 1 Version 1' : 'Number of variants - Step 1'])) });

test('the copy after the change, in the approval 2 format: emails grouped, variants A/B, thread reply without a subject, changed marked', () => {
  const t = copyBlocksAfter(current, change);
  assert.match(t, /^\*Email 1 · changed\*\nVariant A\nSubject: product page\n\nHey \{FIRST_NAME\},\n\nNoticed \{COMPANY\} sells \{HERO_PRODUCT\} on Shopify\.\n\nVariant B\nSubject: product page\n\nHey/);
  assert.match(t, /\*Email 2 · same thread\*\nHere's what the review would cover\./);
  assert.match(t, /\*Email 3\*\nSubject: quick one\n\nIf someone else owns/);
  assert.doesNotMatch(t, /rec[A-Za-z0-9]{14}|Variant 1:|…/);
});

test('step line: campaign name, which emails, no record ID or raw fields', () => {
  const s = { ...step(change), label: 'Human Marketing - Product Page Video', changedEmails: [1] } as ReadyStep;
  assert.ok(isCopyStep(s));
  assert.equal(stepLine(s, 0), '1. Save the new copy shown above to "Human Marketing - Product Page Video" (Email 1). If the client has not approved this copy yet (waiting on them, or approved but not sending yet), it goes back to them: they get the review email and a new 48-hour clock, and nothing is built or sent until they approve');
  const withCount = { ...step({ ...change, [CC.variants[0]]: '1' }), label: 'X', changedEmails: [1, 2, 3] } as ReadyStep;
  assert.equal(stepLine(withCount, 1), '2. Save the new copy shown above to "X" (Emails 1, 2 and 3); also Number of variants - Step 1 = 1. If the client has not approved this copy yet (waiting on them, or approved but not sending yet), it goes back to them: they get the review email and a new 48-hour clock, and nothing is built or sent until they approve');
  assert.equal(emailList([2]), 'Email 2');
});

test('copyPreview reads the campaign, labels the step and builds the section; the card keeps the whole copy', async () => {
  const at = { list: async (t: string, f: string) => (t === CAMPAIGNS_TABLE && f.includes(REC) ? [{ id: REC, fields: current }] : []) };
  const pv = await copyPreview(at, [step(change)]);
  assert.equal((pv.steps[0] as any).label, 'Human Marketing - Product Page Video');
  assert.match(pv.checked, /^### Human Marketing - Product Page Video\n\*Email 1 · changed\*/);
  const card = changeCardFields({ agent: 'Atlas', title: 'Human: Zack\'s 5 points', why: 'Smallest change', checked: `Only Zack's 5 points change.\n\n${pv.checked}`, steps: pv.steps as ReadyStep[] });
  assert.ok(String(card[DF.checked]).includes('Variant B'), 'not cut at 2,000');
  assert.doesNotMatch(String(card[DF.fix]), /rec[A-Za-z0-9]{14}/);
  // HQ draws it like approval 2.
  const v = web.copyChangeView(card[DF.checked]);
  assert.equal(v.rest, "Only Zack's 5 points change.");
  assert.equal(v.campaigns[0].name, 'Human Marketing - Product Page Video');
  assert.equal(v.campaigns[0].emails[0].head, 'Email 1 · changed');
  assert.equal(v.campaigns[0].emails[0].variants.length, 2);
  assert.equal(v.campaigns[0].emails[0].variants[0].subject, 'product page');
  assert.equal(v.campaigns[0].emails[1].head, 'Email 2 · same thread');
  assert.equal(web.copyChangeView('Just a note.'), null, 'other cards keep the normal view');
});

test('open copy cards made before today are redrawn once; Action Input never changes', async () => {
  const input = JSON.stringify({ steps: [step(change)] });
  const updates: { id: string; f: Record<string, unknown> }[] = [];
  const at = {
    list: async (t: string) => (t === DECISIONS ? [
      { id: 'recCard00000000001', fields: { [DF.title]: 'Human: Zack', [DF.checked]: 'Only his 5 points.', [DF.fix]: 'On ✅ the engine runs exactly these 1 step, in order (it stops at the first failure):\n1. Airtable: Update record recO6sG2SxadKrylg in Campaigns: Script Copy Email 1 (Review) = Variant 1…', [DF.actionInput]: input } },
      { id: 'recCard00000000002', fields: { [DF.title]: 'Pause', [DF.actionInput]: JSON.stringify({ steps: [{ system: 'engine', job: 'campaign.pause', input: {} }] }) } },
    ] : t === CAMPAIGNS_TABLE ? [{ id: REC, fields: current }] : []),
    update: async (_t: string, id: string, f: Record<string, unknown>) => { updates.push({ id, f }); },
  };
  assert.deepEqual(await refreshCopyChangeCards(at), ['Human: Zack']);
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.keys(updates[0].f).sort(), [DF.checked, DF.fix].sort());
  assert.match(String(updates[0].f[DF.checked]), /^Only his 5 points\.\n\n### Human Marketing - Product Page Video\n\*Email 1 · changed\*/);
  assert.match(String(updates[0].f[DF.fix]), /\n1\. Save the new copy shown above to "Human Marketing - Product Page Video" \(Email 1\)\. If the client has not approved this copy yet/);
  assert.equal(beforeCopy(String(updates[0].f[DF.checked])), 'Only his 5 points.');
});

test('"{FIRST\\_NAME}" (a chat markdown escape) is cleaned out of copy before it is saved; other fields untouched', async () => {
  const { cleanCopyValue, cleanCopyFields } = await import('../src/campaign/copyCard.js');
  assert.equal(cleanCopyValue('Hey {FIRST\\_NAME}, {HERO\\_PRODUCT} at {COMPANY}. Keep a\\_b outside braces.'), 'Hey {FIRST_NAME}, {HERO_PRODUCT} at {COMPANY}. Keep a\\_b outside braces.');
  const body = CAMPAIGN_FIELDS['Campaign Body 1 Version 1'];
  assert.deepEqual(cleanCopyFields(CAMPAIGNS_TABLE, { [body]: 'Hi {FIRST\\_NAME}', [NAME]: 'x\\_y' }), { [body]: 'Hi {FIRST_NAME}', [NAME]: 'x\\_y' });
  assert.deepEqual(cleanCopyFields('tblOther0000000000', { a: '{X\\_Y}' }), { a: '{X\\_Y}' });
});

test('✅ on a copy card sends a campaign waiting on the client back for approval (Alex 2026-12-08); others are left alone', async () => {
  const { resubmitToClient, resubmitFields, copyCampaigns, RESUBMIT_NOTE } = await import('../src/campaign/copyCard.js');
  const REC2 = 'recjZxOMCaTczXIwm', REC3 = 'recAAAAAAAAAAAAAA';
  const stages: Record<string, string> = { [REC]: 'Client Review', [REC2]: 'Changes Requested', [REC3]: 'Client Approved' };
  const status: Record<string, string> = {};
  const writes: [string, Record<string, unknown>][] = [];
  const at = { get: async (_t: string, id: string) => ({ fields: { [CC.workflow]: stages[id], [CAMPAIGN_FIELDS['Campaign Status']]: status[id] ?? '' } }), update: async (_t: string, id: string, f: Record<string, unknown>) => { writes.push([id, f]); } };
  const s = (rec: string, label: string) => ({ ...step(change), record_id: rec, label });
  const steps = [s(REC, 'Product Page Video'), s(REC, 'Product Page Video'), s(REC2, 'AI Search Scorecard'), s(REC3, 'Old one')];
  assert.deepEqual(copyCampaigns(steps), [REC, REC2, REC3]);
  const now = new Date('2026-12-08T17:00:00Z'); // Tuesday
  const lines = await resubmitToClient(at, steps, now);
  assert.deepEqual(writes.map((w) => w[0]), [REC, REC2]);
  assert.deepEqual(writes[0][1], resubmitFields(now));
  assert.equal(writes[0][1][CC.workflow], 'Client Review');
  assert.equal(writes[0][1][CC.submittedAt], '2026-12-08T17:00:00.000Z');
  assert.equal(writes[0][1][CC.autoApproveAt], '2026-12-10T17:00:00.000Z');
  assert.equal(writes[0][1][CC.approvalSource], '');
  assert.match(lines[0], /"Product Page Video" sent back to the client/);
  assert.match(lines[2], /"Old one" not sent back to the client: it is not waiting on the client \(Client Approved\)/);
  // Human Marketing 2026-12-08: auto-approved (Build Ready, spintax done) but not in EmailBison yet = sent back.
  const { notBackWhy } = await import('../src/campaign/copyCard.js');
  assert.equal(notBackWhy('Build Ready', 'Spintax Generated'), '');
  assert.equal(notBackWhy('Approved', ''), '');
  assert.equal(notBackWhy('Launch Ready', 'Active'), 'it is already in EmailBison (Active)');
  assert.equal(notBackWhy('Live', 'Active'), 'it is already in EmailBison (Active)');
  stages[REC3] = 'Build Ready'; status[REC3] = 'Spintax Generated'; writes.length = 0;
  await resubmitToClient(at, [s(REC3, 'Old one')], now);
  assert.equal(writes[0]?.[1][CC.workflow], 'Client Review');
  assert.match(stepLine({ ...step(change), label: 'X', changedEmails: [1] } as ReadyStep, 0), new RegExp(RESUBMIT_NOTE.slice(0, 30)));
  // A Friday submission skips the weekend.
  assert.equal(resubmitFields(new Date('2026-12-11T17:00:00Z'))[CC.autoApproveAt], '2026-12-15T17:00:00.000Z');
  // One campaign failing never stops the others.
  const bad = { get: async () => { throw new Error('Airtable busy'); }, update: async () => undefined };
  assert.match((await resubmitToClient(bad, [s(REC, 'P')], now))[0], /NOT sent back to the client: Airtable busy/);
});
