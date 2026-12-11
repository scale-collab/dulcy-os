// company/org-chart.md is generated from engine/src/hq/agents.ts (Alex 2026-12-11: agents know who they report to).
// This test fails when the two drift. To regenerate after changing agents.ts:
//   UPDATE_ORG_CHART=1 npx tsx --test test/orgChart.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orgChartMarkdown } from '../src/hq/agents.js';

/** The repo root (works from test/ under tsx and from dist/test after tsc). */
function repoRoot(): string {
  let d = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) { if (fs.existsSync(path.join(d, 'CLAUDE.md')) && fs.existsSync(path.join(d, 'company'))) return d; d = path.dirname(d); }
  throw new Error('repo root not found');
}

test('company/org-chart.md matches agents.ts (regenerate with UPDATE_ORG_CHART=1)', () => {
  const file = path.join(repoRoot(), 'company', 'org-chart.md');
  const want = orgChartMarkdown();
  if (process.env.UPDATE_ORG_CHART === '1') fs.writeFileSync(file, want);
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  assert.equal(have, want, 'company/org-chart.md drifted from engine/src/hq/agents.ts: run UPDATE_ORG_CHART=1 npx tsx --test test/orgChart.test.ts in engine/');
  // Spot checks against RULES 2026-11-30.
  assert.match(want, /\| Echo \| Inbox \| Atlas \|/);
  assert.match(want, /^- Alex \(owner\)\n {2}- Ada \(COO\)\n {4}- Atlas/m);
});
