// Ledger couldn't price the AI spend: "token" in input_tokens / output_tokens hid the usage counts (Alex 2026-12-10).
// Count columns are readable; real secrets stay hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hiddenCol } from '../src/hq/chatEngine.js';

test('AI usage counts are readable, secrets stay hidden', () => {
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_read_input_tokens']) assert.equal(hiddenCol(k), false, k);
  for (const k of ['token', 'access_token', 'refresh_token', 'api_key', 'password', 'oauth_tokens', 'tokens_secret']) assert.equal(hiddenCol(k), true, k);
  assert.equal(hiddenCol('agent'), false);
});
