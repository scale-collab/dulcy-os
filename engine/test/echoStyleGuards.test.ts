// Josh 2026-12-02: a reply went out as one block with "Just following up". Canned phrases are a hard check now,
// and single-line drafts get real paragraphs before sending.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/worker.js';
import { draftProblems, cannedPhrase, rulesFixInstruction } from '../src/agents/draftRules.js';
import { toHtml, withParagraphs } from '../src/agents/replies.js';

const base = { intent: 'Interested', times: [] as string[], link: '', prospect: 'Sounds good' };

test('canned follow-up phrases are caught', () => {
  for (const d of ['Hi Polly and Luis,\nJust following up on the creator options.', 'Checking in on this.', 'Circling back here', 'Bumping this to the top', 'Touching base on the deck']) {
    assert.ok(cannedPhrase(d), d);
    assert.ok(draftProblems({ ...base, draft: d }).some((p) => p.includes('canned')), d);
  }
  assert.equal(cannedPhrase('Hi Polly,\n\nHere are the 3 creators we picked for Perlego.'), '');
  // Quoted thread below the reply does not count.
  assert.equal(cannedPhrase('Thanks Polly.\n\nOn Tue, Dec 1, Jack wrote:\n> just following up'), '');
  assert.match(rulesFixInstruction('x', ['a canned follow-up phrase'], { times: [] }), /blank line/);
});

test('single-line drafts get paragraphs; spaced drafts stay as written', () => {
  const flat = 'Hi Polly and Luis,\nHere are the creator options.\nWant me to send the brief?\nBest,\nJack Morgan\nScroll Stop';
  assert.equal(withParagraphs(flat), 'Hi Polly and Luis,\n\nHere are the creator options.\n\nWant me to send the brief?\n\nBest,\nJack Morgan\nScroll Stop');
  assert.equal(toHtml(flat), '<p>Hi Polly and Luis,</p><p>Here are the creator options.</p><p>Want me to send the brief?</p><p>Best,<br>Jack Morgan<br>Scroll Stop</p>');
  const spaced = 'Hi Polly,\n\nLine one\nline two\n\nBest,\nJack';
  assert.equal(withParagraphs(spaced), spaced);
  assert.equal(toHtml('One line only'), '<p>One line only</p>');
});
