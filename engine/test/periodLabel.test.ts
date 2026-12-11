import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xeroPeriod, periodLabel, periodStamp, labelCheck } from '../src/hq/periodLabel.js';

const report = (title: string) => ({ Reports: [{ ReportTitles: ['Profit and Loss', 'Dulcy Media', title] }] });
const SEP_NOV = { from: '2026-09-01', to: '2026-11-30' };
const NOV = { from: '2026-11-01', to: '2026-11-30' };

test('Xero report period: its own title wins, then the dates asked for', () => {
  assert.deepEqual(xeroPeriod('/Reports/ProfitAndLoss', { fromDate: '2026-11-01', toDate: '2026-11-30' }, report('1 September 2026 to 30 November 2026')), SEP_NOV);
  assert.deepEqual(xeroPeriod('/Reports/ProfitAndLoss', {}, report('For the month ended 30 November 2026')), NOV);
  assert.deepEqual(xeroPeriod('/Reports/ProfitAndLoss?fromDate=2026-11-01&toDate=2026-11-30', {}, {}), NOV);
  assert.deepEqual(xeroPeriod('/Reports/BankSummary', { fromDate: '2026-12-01', toDate: '2026-12-10' }, {}), { from: '2026-12-01', to: '2026-12-10' });
  assert.equal(xeroPeriod('/Invoices', {}, {}), null);
  assert.equal(xeroPeriod('/Reports/ProfitAndLoss', {}, {}), null);
});

test('labels say exactly what was read', () => {
  assert.equal(periodLabel(SEP_NOV), 'Sep 1 to Nov 30, 2026 (3 months: Sep, Oct, Nov)');
  assert.equal(periodLabel(NOV), 'Nov 1 to Nov 30, 2026 (all of November)');
  assert.equal(periodLabel({ from: '2026-12-01', to: '2026-12-10' }), 'Dec 1 to Dec 10, 2026 (part of December only)');
  assert.equal(periodLabel({ from: '2025-12-01', to: '2026-01-31' }), 'Dec 1, 2025 to Jan 31, 2026 (2 months: Dec, Jan)');
  assert.match(periodStamp(SEP_NOV), /cover Sep 1 to Nov 30, 2026 .*never call them one month/);
});

test('Alex 2026-12-10: Sep to Nov numbers headed "November breakdown" get a correction line', () => {
  const wrong = '**November breakdown**\nRevenue: $10,000\nNet: -$1,000';
  assert.match(labelCheck(wrong, [SEP_NOV]) ?? '', /cover Sep 1 to Nov 30, 2026 \(3 months: Sep, Oct, Nov\), not a single month/);
});

test('correct labels pass', () => {
  assert.equal(labelCheck('**November**: revenue $5,000, net -$500', [NOV]), null);
  assert.equal(labelCheck('September to November: revenue $10,000', [SEP_NOV]), null);
  assert.equal(labelCheck('Last 3 months (to November): revenue $10,000', [SEP_NOV]), null);
  assert.equal(labelCheck('November alone: $5,000; Sep to Nov total: $10,000', [NOV, SEP_NOV]), null);
  assert.equal(labelCheck('Revenue $10,000, net -$1,000', [SEP_NOV]), null); // no month named
  assert.equal(labelCheck('November revenue $5,000', []), null); // no Xero report read
  assert.equal(labelCheck('You may want to cut software.', [SEP_NOV]), null); // "may" is not a month
});
