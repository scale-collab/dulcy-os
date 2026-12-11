// Alex 2026-12-11 (spending review): each agent reads a rules digest instead of all of RULES.md (cost), and HQ chat
// no longer reads only the OLDEST 60k characters (it missed every newer rule). Fake rules text plus the real file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ruleSections, rulesDigestOf, rulesFor } from '../src/agents/rulesDigest.js';

const pad = (n: number) => 'x'.repeat(n);
const FAKE = [
  '# Standing rules', '',
  '## How to read these rules (Alex, 2026-11-30)', 'newest wins', '',
  '## Safety and approval', `never send without OK ${pad(200)}`, '',
  '## Old Echo reply rule (Alex, 2026-11-01)', `echo old ${pad(300)}`, '',
  '## Old Ledger invoice rule (Alex, 2026-11-02)', `ledger old ${pad(300)}`, '',
  '## Campaign list goals (Alex, 2026-11-30)', `atlas lists ${pad(300)}`, '',
  '### 2026-12-10: Booking asks for replies (Alex)', `echo new ${pad(300)}`, '',
  '### 2026-12-10: Newest general thing (Alex)', `general new ${pad(300)}`, '',
].join('\n');

test('sections: ## and ### headings, the preamble first', () => {
  const s = ruleSections(FAKE);
  assert.equal(s[0].heading, '');
  assert.equal(s.length, 8);
  assert.match(s[7].heading, /Newest general/);
});

test('the digest keeps the always-on rules, the agent\'s own rules, then the newest others; file order; capped', () => {
  const d = rulesDigestOf(FAKE, 'Echo', 1400);
  assert.ok(d.length <= 1400 + 120, String(d.length));
  for (const want of ['How to read', 'Safety and approval', 'Old Echo reply', 'Booking asks for replies', 'Newest general']) assert.ok(d.includes(want), want);
  assert.ok(!d.includes('Old Ledger invoice'), 'old rules about other work go first');
  assert.ok(d.indexOf('Old Echo reply') < d.indexOf('Booking asks'), 'file order kept');
  assert.match(d, /older rule sections about other work are not shown/);
  const l = rulesDigestOf(FAKE, 'Ledger', 1400);
  assert.ok(l.includes('Old Ledger invoice') && !l.includes('Old Echo reply'));
  assert.equal(rulesDigestOf(FAKE, 'Echo', 100_000), FAKE, 'small enough: the whole file');
});

test('real RULES.md: every agent gets the newest rules and at most the cap (not the oldest 60k)', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  for (const a of ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna']) {
    const d = rulesFor(repo, a, 60_000);
    assert.ok(d.length <= 60_300, `${a} ${d.length}`);
    assert.match(d, /Safety and approval/, a);
    assert.match(d, /workspace 65 stays Inactive/, `${a} sees a 2026-12-10 rule`);
  }
});
