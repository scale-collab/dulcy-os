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
  assert.equal(toHtml(flat), '<div>Hi Polly and Luis,<br><br>Here are the creator options.<br><br>Want me to send the brief?<br><br>Best,<br>Jack Morgan<br>Scroll Stop</div>');
  const spaced = 'Hi Polly,\n\nLine one\nline two\n\nBest,\nJack';
  assert.equal(withParagraphs(spaced), spaced);
  assert.equal(toHtml('One line only'), '<div>One line only</div>');
});

test('Cosmic Tresses reply (Josh 2026-12-08): a blank line between greeting, body and question in the sent email, no <p> tags', () => {
  const draft = 'Hi Yuki,\n\nHappy to do Friday. We help brands like Cosmic Tresses show up when people search Google.\n\nWould Friday, December 11 at 7:30 AM or 8:00 AM PST work for you?';
  const html = toHtml(draft);
  assert.equal(html, '<div>Hi Yuki,<br><br>Happy to do Friday. We help brands like Cosmic Tresses show up when people search Google.<br><br>Would Friday, December 11 at 7:30 AM or 8:00 AM PST work for you?</div>');
  assert.doesNotMatch(html, /<p>/);
  // Written with single line breaks: still spaced.
  assert.equal(toHtml(draft.replace(/\n\n/g, '\n')), html);
});
