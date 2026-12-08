// Atlas's final copy review on the steps EmailBison will send (campaign/copyLint.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sequenceCopyProblems } from '../src/campaign/copyLint.js';

const ok = { order: 1, email_subject: 'repair capacity', email_body: 'Hey {FIRST_NAME},<br><br>{Holiday|Busy} season at {COMPANY}.', variant: false };

test('clean copy (spintax, variables, thread step with no subject) has no problems', () => {
  assert.deepEqual(sequenceCopyProblems([
    { id: 1, ...ok },
    { id: 2, order: 2, email_subject: '', email_body: 'Following up, {FIRST_NAME}.', thread_reply: true, variant: false },
    { id: 3, order: 3, email_subject: 'Re: repair capacity', email_body: 'Last one.', thread_reply: true, variant: false },
    { id: 4, order: 1, email_subject: 'repair capacity', email_body: 'Other angle.', variant: true, variant_from_step_id: 1 },
  ]), []);
});

test('the MJJ bug: "Variant 1:" / "Variant 2:" in subjects, and "Re: Variant 1:" on thread steps', () => {
  const p = sequenceCopyProblems([
    { id: 1, ...ok, email_subject: 'Variant 1: repair capacity' },
    { id: 2, order: 2, email_subject: 'Re: Variant 1: repair capacity', email_body: 'x', thread_reply: true, variant: false },
    { id: 5, order: 1, email_subject: 'Variant 2: repair capacity', email_body: 'y', variant: true, variant_from_step_id: 1 },
  ]);
  assert.deepEqual(p, [
    'email 1 subject: has a "Variant 1:" label',
    'email 2 subject: has a "Variant 1:" label',
    'email 1 variant 2 subject: has a "Variant 2:" label',
  ]);
});

test('other things a prospect must never see', () => {
  const p = sequenceCopyProblems([
    { id: 1, order: 1, email_subject: 'Subject: hello', email_body: 'Version A - Hi [First Name], {{company}} TODO', variant: false },
    { id: 2, order: 2, email_subject: 'Re: Re: hello', email_body: '', thread_reply: false, variant: false },
    { id: 3, order: 3, email_subject: 'hi', email_body: 'Hi {FIRST_NAME, {a|b}', variant: false },
  ]).join('\n');
  assert.match(p, /email 1 subject: starts with "Subject:"/);
  assert.match(p, /email 1 body: has a "Version A -" label/);
  assert.match(p, /email 1 body: has an unfilled placeholder "\[First Name\]"/);
  assert.match(p, /email 1 body: has \{\{ \}\}/);
  assert.match(p, /email 1 body: has a draft note "TODO"/);
  assert.match(p, /email 2 subject: starts with "Re: Re:"/);
  assert.match(p, /email 2 body: is empty/);
  assert.match(p, /email 3 body: spintax\/variable braces are broken/);
});

test('an empty subject on a first email (not a thread reply) is a problem', () => {
  assert.deepEqual(sequenceCopyProblems([{ id: 1, ...ok, email_subject: '' }]), ['email 1 subject: is empty']);
});

test('normal words are not labels ("version 2 of our app", "option to ship")', () => {
  assert.deepEqual(sequenceCopyProblems([{ id: 1, ...ok, email_subject: 'quick question', email_body: 'We launched version 2 of our app and an option to ship it.' }]), []);
});

test('a backslash inside a variable ("{FIRST\\_NAME}") is a broken variable', () => {
  assert.deepEqual(sequenceCopyProblems([{ id: 1, order: 1, email_subject: 'hi', email_body: 'Hey {FIRST\\_NAME},', variant: false }]), ['email 1 body: has a broken variable "{FIRST\\_NAME}" (a backslash inside { })']);
});
