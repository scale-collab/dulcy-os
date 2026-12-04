// HQ reads Xero's money at most every 30 minutes (Alex 2026-12-04: Xero's 5,000-a-day limit kept stopping Ledger's
// daily prep; HQ re-read Xero every 3 minutes while a tab was open). Refresh still reads live; a failed read shows the
// last good copy. Pure: a fake Xero client, no database.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { primeFinance, readFinance, XERO_MONEY_MS, _resetFinanceCache } from '../src/hq/finance.js';

let calls = 0; let fail = false;
const xero = {
  get: async () => { calls++; if (fail) throw new Error('Xero Reports/ProfitAndLoss: HTTP 429 (day limit)'); return {}; },
  pages: async () => { calls++; if (fail) throw new Error('Xero Invoices: HTTP 429 (day limit)'); return []; },
};
const sheets = { tab: async () => [] as string[][] };
beforeEach(() => { _resetFinanceCache(); calls = 0; fail = false; });

test('the 3-minute background refresh reuses Xero for 30 minutes; the sheet is still read', async () => {
  assert.equal(XERO_MONEY_MS, 30 * 60_000);
  let sheetReads = 0;
  const deps = { xero, sheets: { tab: async () => { sheetReads++; return [] as string[][]; } } };
  await primeFinance(deps);
  const first = calls;
  assert.ok(first >= 3, 'P&L this month, last month, open invoices');
  await primeFinance(deps); await primeFinance(deps);
  assert.equal(calls, first, 'no new Xero calls within 30 minutes');
  assert.equal(sheetReads, 3, 'the P&L sheet keeps its refresh');
});

test('Refresh reads Xero live', async () => {
  await primeFinance({ xero, sheets });
  const first = calls;
  _resetFinanceCache({ keepXero: true }); // past the 30-second refresh guard
  await readFinance({ xero, sheets }, new Date(), true);
  assert.ok(calls > first, 'refresh=true calls Xero again');
});

test('a failed Xero read shows the last good copy with the reason', async () => {
  await readFinance({ xero, sheets }, new Date(), true);
  fail = true; _resetFinanceCache({ keepXero: true });
  const f = await readFinance({ xero, sheets }, new Date(), true);
  assert.ok(f.xero, 'the earlier copy is kept');
  assert.ok(f.errors.some((e) => /Xero not read: .*day limit.*showing the copy from .* ET/.test(e)), f.errors.join(' | '));
});

test('no earlier copy: a failed read is an error line and no Xero numbers', async () => {
  fail = true;
  const f = await readFinance({ xero, sheets }, new Date(), true);
  assert.equal(f.xero, null);
  assert.ok(f.errors.some((e) => /^Xero not read: .*day limit/.test(e)));
});
