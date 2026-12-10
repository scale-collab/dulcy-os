// Ledger's line in Ada's report (Alex 2026-12-10, round 7): cash, maxed cards, what is due in 7 days, what clients owe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bankTotal, cardDue, ledgerLine, moneyHeadline, nextPayroll, type MoneyFacts } from '../src/agents/adaMoney.js';

const NOW = Date.parse('2026-12-10T14:00:00Z');
const card = (card: string, dueDate: string, balance: number, minimum: number, available: number | null) => ({ card, dueDate, statement: balance, balance, minimum, available, apr: '' });

test('card due dates and the next payroll', () => {
  assert.equal(cardDue('12/14/2026', '2026-12-10'), '2026-12-14');
  assert.equal(cardDue('14', '2026-12-10'), '2026-12-14');
  assert.equal(cardDue('5th', '2026-12-10'), '2027-01-05');
  assert.equal(cardDue('1/3', '2026-12-10'), '2027-01-03');
  assert.equal(cardDue('', '2026-12-10'), '');
  assert.equal(nextPayroll('2026-11-30', 14, '2026-12-10'), '2026-12-14');
  assert.equal(nextPayroll('2026-11-30', 14, '2026-12-14'), '2026-12-14');
  assert.equal(nextPayroll(undefined, 14, '2026-12-10'), '');
});

test('Ledger line and the bottom-line money sentence', () => {
  const f: MoneyFacts = {
    cash: 4200, cards: [card('Amex Gold', '12/12/2026', 9800, 250, 40), card('Chase Ink', '20', 8600, 180, 1400)],
    owed: { total: 6000, late: 1, lateTotal: 2500 }, month: { income: 21000, costs: 17500 }, payroll: { date: '2026-12-14', amount: 2600, currency: 'USD' },
  };
  assert.equal(ledgerLine(f, NOW), '$4,200 in the bank · $18,400 on cards, 1 maxed (Amex Gold) · due in 7 days $2,850: Amex Gold minimum $250 12/12, payroll $2,600 12/14 · clients owe $6,000 (1 late, $2,500) · this month $21,000 in, $17,500 out');
  assert.equal(moneyHeadline(f, NOW), 'Money is tight: $4,200 in the bank, $2,850 due in the next 7 days (payroll 12/14), 1 card maxed.');
  assert.match(ledgerLine({ cash: null, cards: null, owed: null, month: null, payroll: null }, NOW), /cash, cards, invoices UNKNOWN \(not read\)/);
});

test('Xero Bank Summary total', () => {
  const r = { Reports: [{ Rows: [{ RowType: 'Header' }, { RowType: 'Section', Rows: [{ RowType: 'Row', Cells: [{ Value: 'Mercury' }, { Value: '1.00' }, { Value: '5.00' }, { Value: '2.00' }, { Value: '4.00' }] }, { RowType: 'SummaryRow', Cells: [{ Value: 'Total' }, { Value: '1' }, { Value: '5' }, { Value: '2' }, { Value: '4,200.50' }] }] }] }] };
  assert.equal(bankTotal(r), 4200.5);
  assert.equal(bankTotal({}), null);
});
