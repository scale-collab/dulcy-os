// Model split for the API budget (Alex 2026-12-04): Opus for campaigns and analysis, Sonnet for everyday work,
// Haiku for sorting mail. Haiku has no server-side refusal fallback, so it is never sent one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { fallbackParams } from '../src/providers/claude.js';

const base = { ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv;

test('default models: Opus heavy, Sonnet everyday and Echo, Haiku for sorting', () => {
  const c = loadConfig(base);
  assert.equal(c.claudeModel, 'claude-opus-5-5');
  assert.equal(c.lightModel, 'claude-sonnet-5-5');
  assert.equal(c.echoModel, 'claude-sonnet-5-5');
  assert.equal(c.watchModel, 'claude-haiku-5-5');
});

test('each model can be set on the server; ECHO_MODEL follows LIGHT_MODEL unless set', () => {
  const c = loadConfig({ ...base, LIGHT_MODEL: 'claude-opus-5-5', WATCH_MODEL: 'claude-sonnet-5-5' });
  assert.equal(c.lightModel, 'claude-opus-5-5');
  assert.equal(c.echoModel, 'claude-opus-5-5');
  assert.equal(c.watchModel, 'claude-sonnet-5-5');
  assert.equal(loadConfig({ ...base, ECHO_MODEL: 'claude-opus-5-5' }).echoModel, 'claude-opus-5-5');
});

test('refusal fallback only on models that have one', () => {
  assert.deepEqual(fallbackParams('claude-haiku-5-5'), {});
  assert.deepEqual(fallbackParams('claude-sonnet-5-5'), { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  assert.deepEqual(fallbackParams('claude-opus-5-5'), { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
});
