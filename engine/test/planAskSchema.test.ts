// The plan Claude is asked for must stay simple enough for the API (System Issue recU84tQ5HR6bExTc, 2026-12-01:
// 16 optional fields → 400 "Schema is too complex"). No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { Plan, PlanAsk } from '../src/agents/campaignPlan.js';

function optionalCount(schema: unknown): number {
  let n = 0;
  const walk = (o: any) => {
    if (!o || typeof o !== 'object') return;
    if (o.type === 'object' && o.properties) { const req = new Set(o.required ?? []); n += Object.keys(o.properties).filter((k) => !req.has(k)).length; }
    Object.values(o).forEach(walk);
  };
  walk(schema);
  return n;
}

test('PlanAsk: every plan field is required (at most 2 optional in the whole schema)', () => {
  const f: any = betaZodOutputFormat(PlanAsk as any);
  assert.ok(optionalCount(f.schema ?? f) <= 2, `optional fields: ${optionalCount(f.schema ?? f)}`);
});

test('PlanAsk keeps every Plan field', () => {
  assert.deepEqual(Object.keys(PlanAsk.shape).sort(), Object.keys(Plan.shape).sort());
});
