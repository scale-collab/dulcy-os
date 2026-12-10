// Ledger's line in Ada's morning report (Alex 2026-12-10: "some of the credit cards are maxed out, we have bills
// coming up, payroll due on the 14th, money is tight, so Ledger having nothing to say is strange"). Read only:
// cash in the bank (Xero Bank Summary), the cards (P/L sheet DEBT block), card payments and payroll due in the next
// 7 days, money clients owe (open Xero invoices) and this month's income vs costs (Xero P&L).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { CardDebt, Finance } from '../hq/finance.js';

export interface MoneyFacts {
  cash: number | null;
  cards: CardDebt[] | null;
  owed: { total: number; late: number; lateTotal: number } | null;
  month: { income: number; costs: number } | null;
  payroll: { date: string; amount: number; currency: string } | null;
}
const DAY = 86_400_000;
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const ymd = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** A card's due date as YYYY-MM-DD on or after today: "12/14/2026", "12/14", or a day of the month ("14", "14th"). Pure. */
export function cardDue(x: string, today: string): string {
  const s = String(x ?? '').trim();
  const full = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (full) return `${full[3]}-${full[1].padStart(2, '0')}-${full[2].padStart(2, '0')}`;
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const md2 = /^(\d{1,2})\/(\d{1,2})$/.exec(s);
  const pick = (mm: number, dd: number) => { const d = `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; return d >= today ? d : `${mm === 12 ? y + 1 : y}-${String(mm === 12 ? 1 : mm + 1).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; };
  if (md2) { const d = `${y}-${md2[1].padStart(2, '0')}-${md2[2].padStart(2, '0')}`; return d >= today ? d : `${y + 1}${d.slice(4)}`; }
  const day = /^(\d{1,2})(?:st|nd|rd|th)?$/i.exec(s);
  if (day && Number(day[1]) >= 1 && Number(day[1]) <= 31) return pick(m, Number(day[1]));
  return '';
}

/** The next payroll date on the fixed schedule (PAYROLL_FIRST_DATE + n × PAYROLL_EVERY_DAYS), today included. Pure. */
export function nextPayroll(first: string | undefined, every: number, today: string): string {
  if (!first || !/^\d{4}-\d{2}-\d{2}$/.test(first)) return '';
  const t0 = Date.parse(`${first}T12:00:00Z`), t = Date.parse(`${today}T12:00:00Z`);
  if (t <= t0) return first;
  const n = Math.ceil((t - t0) / DAY / Math.max(1, every));
  return new Date(t0 + n * Math.max(1, every) * DAY).toISOString().slice(0, 10);
}

/** A card counts as maxed when $100 or less is left to spend. Pure. */
export const MAXED_AT = 100;
/** Ledger's line: cash, maxed cards, what is due in 7 days, what clients owe, this month. UNKNOWN parts are left out and named. Pure. */
export function ledgerLine(f: MoneyFacts, nowMs: number): string {
  const today = ymd(nowMs), week = ymd(nowMs + 7 * DAY);
  const parts: string[] = [];
  const unknown: string[] = [];
  if (f.cash !== null) parts.push(`${usd(f.cash)} in the bank`); else unknown.push('cash');
  if (f.cards) {
    const maxed = f.cards.filter((c) => c.available !== null && c.available <= MAXED_AT);
    const owing = f.cards.reduce((a, c) => a + c.balance, 0);
    parts.push(`${usd(owing)} on cards${maxed.length ? `, ${maxed.length} maxed (${maxed.map((c) => c.card).join(', ')})` : ''}`);
  } else unknown.push('cards');
  const due: { d: string; what: string; amount: number }[] = [];
  for (const c of f.cards ?? []) { const d = cardDue(c.dueDate, today); if (d && d <= week && c.minimum > 0) due.push({ d, what: `${c.card} minimum`, amount: c.minimum }); }
  if (f.payroll && f.payroll.date <= week) due.push({ d: f.payroll.date, what: 'payroll', amount: f.payroll.amount });
  due.sort((a, b) => a.d.localeCompare(b.d));
  if (due.length) parts.push(`due in 7 days ${usd(due.reduce((a, x) => a + x.amount, 0))}: ${due.map((x) => `${x.what} ${usd(x.amount)} ${md(x.d)}`).join(', ')}`);
  else if (f.payroll) parts.push(`next payroll ${usd(f.payroll.amount)} on ${md(f.payroll.date)}`);
  if (f.owed) parts.push(f.owed.total ? `clients owe ${usd(f.owed.total)}${f.owed.late ? ` (${f.owed.late} late, ${usd(f.owed.lateTotal)})` : ''}` : 'no client invoice open');
  else unknown.push('invoices');
  if (f.month) parts.push(`this month ${usd(f.month.income)} in, ${usd(f.month.costs)} out`);
  return [...parts, unknown.length ? `${unknown.join(', ')} UNKNOWN (not read)` : ''].filter(Boolean).join(' · ');
}

/** Card accounts by name when Xero's account list can't be read (Alex 2026-12-10: the bank showed $-22,958 because the
 *  Bank Summary also lists the credit cards, which are money owed, not cash). */
export const CARD_ACCOUNT = /card|amex|american express|chase ink|visa|mastercard|capital one|credit/i;
/** Xero Bank Summary: the closing balance of the real bank accounts, cards left out (they show on the cards line). Pure. */
export function bankTotal(report: any, cardNames: Set<string> = new Set()): number | null {
  const rows: any[] = report?.Reports?.[0]?.Rows ?? [];
  const head: string[] = (rows.find((r) => r?.RowType === 'Header')?.Cells ?? []).map((c: any) => String(c?.Value ?? '').toLowerCase());
  const ci = head.findIndex((h) => /closing/.test(h));
  let total: number | null = null;
  for (const sec of rows) for (const r of sec?.Rows ?? []) {
    if (r?.RowType !== 'Row') continue;
    const cells = r.Cells ?? [];
    const name = String(cells[0]?.Value ?? '').trim();
    if (!name || cardNames.has(name.toLowerCase()) || CARD_ACCOUNT.test(name)) continue;
    const v = Number(String(cells[ci >= 0 ? ci : cells.length - 1]?.Value ?? '').replace(/[,$]/g, ''));
    if (Number.isFinite(v)) total = (total ?? 0) + v;
  }
  return total;
}
/** Names of Xero's credit-card bank accounts (lower case); empty when the list can't be read. Pure. */
export function cardAccountNames(accounts: any): Set<string> {
  return new Set((accounts?.Accounts ?? []).filter((a: any) => a?.BankAccountType === 'CREDITCARD').map((a: any) => String(a?.Name ?? '').trim().toLowerCase()));
}

/** Reads the money for the brief; every part optional (a failure leaves it UNKNOWN, never stops the brief). */
export async function readMoneyFacts(db: Db, cfg: Config, now: Date): Promise<MoneyFacts> {
  const { readFinance } = await import('../hq/finance.js');
  const { createSheetsClient } = await import('../providers/google.js');
  const { createXeroClient } = await import('../providers/xero.js');
  const xero = cfg.xeroClientId && cfg.xeroClientSecret ? createXeroClient(db, cfg) : undefined;
  const sheets = cfg.googleKeyFile ? createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl }) : undefined;
  const fin: Finance | null = await readFinance({ sheets, xero }, now).catch(() => null);
  const cardAccts = xero ? await xero.get('Accounts', { where: 'Type=="BANK"' }).then(cardAccountNames).catch(() => new Set<string>()) : new Set<string>();
  const cash = xero ? await xero.get('Reports/BankSummary', { toDate: ymd(now.getTime()) }).then((r) => bankTotal(r, cardAccts)).catch(() => null) : null;
  const inv = fin?.xero?.invoices ?? null;
  const late = (inv ?? []).filter((i) => i.late);
  const today = ymd(now.getTime());
  const pd = cfg.payrollOn || cfg.payrollFirstDate ? nextPayroll(cfg.payrollFirstDate, cfg.payrollEveryDays, today) : '';
  return {
    cash,
    cards: fin?.sheet?.cards?.length ? fin.sheet.cards : null,
    owed: inv ? { total: inv.reduce((a, i) => a + i.amount, 0), late: late.length, lateTotal: late.reduce((a, i) => a + i.amount, 0) } : null,
    month: fin?.xero ? { income: fin.xero.thisMonth.income, costs: fin.xero.thisMonth.costs } : null,
    payroll: pd ? { date: pd, amount: cfg.payrollAmount, currency: cfg.payrollCurrency } : null,
  };
}

/** One sentence for the bottom line: cash vs what is due in 7 days, maxed cards. Pure. */
export function moneyHeadline(f: MoneyFacts, nowMs: number): string {
  const today = ymd(nowMs), week = ymd(nowMs + 7 * DAY);
  const due = (f.cards ?? []).reduce((a, c) => { const d = cardDue(c.dueDate, today); return d && d <= week ? a + c.minimum : a; }, 0)
    + (f.payroll && f.payroll.date <= week ? f.payroll.amount : 0);
  const maxed = (f.cards ?? []).filter((c) => c.available !== null && c.available <= MAXED_AT).length;
  const bits = [f.cash !== null ? `${usd(f.cash)} in the bank` : '', due ? `${usd(due)} due in the next 7 days${f.payroll && f.payroll.date <= week ? ` (payroll ${md(f.payroll.date)})` : ''}` : '', maxed ? `${maxed} card${maxed === 1 ? '' : 's'} maxed` : ''].filter(Boolean);
  if (!bits.length) return '';
  const tight = f.cash !== null && due > 0 && f.cash < due * 1.5;
  return `Money${tight ? ' is tight' : ''}: ${bits.join(', ')}.`;
}
