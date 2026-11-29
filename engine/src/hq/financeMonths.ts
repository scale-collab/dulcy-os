// HQ round 9 (Alex 2026-11-29): "Show every month: client operations, business operations, personal,
// and all combined." The cost lists only say what is paid each month now, so HQ keeps each month itself:
// every owner read of Finances saves this month's split and lines (an edit later in the month replaces
// it); once a month is over its row stays as it was. Earlier months that HQ did not keep are not shown,
// never guessed. Owner only: the route that calls this is owner only, and members never read the table.
import type { Db } from '../db/pool.js';
import { etYmd } from '../agents/ledger.js';
import { monthRecord, type CostGroup, type MonthRecord, type PnlSheet } from './finance.js';

/** The New York month of a moment, "YYYY-MM". Pure. */
export const monthOf = (now: Date) => etYmd(now).slice(0, 7);
const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));
/** This month's (New York) record, saved when the lists were read; returns the month key either way. */
export async function keepMonth(db: Db, sheet: PnlSheet | null, now = new Date()): Promise<string> {
  const month = monthOf(now);
  const rec = monthRecord(sheet, month);
  if (rec) {
    await db.query(
      `INSERT INTO hq_finance_months (month, client, business, personal, lines, updated_at) VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (month) DO UPDATE SET client = $2, business = $3, personal = $4, lines = $5, updated_at = now()`,
      [rec.month, rec.client, rec.business, rec.personal, JSON.stringify(rec.lines)],
    );
  }
  return month;
}
/** The months HQ kept before `month`, newest first (at most 11). */
export async function keptMonths(db: Db, month: string): Promise<MonthRecord[]> {
  const r = await db.query(`SELECT month, client, business, personal, lines FROM hq_finance_months WHERE month < $1 ORDER BY month DESC LIMIT 11`, [month]);
  return r.rows.map((x: any) => {
    const client = num(x.client), business = num(x.business), personal = num(x.personal);
    const lines = (Array.isArray(x.lines) ? x.lines : []) as { name: string; group: CostGroup; amount: number }[];
    return { month: String(x.month), client, business, personal, all: client === null || business === null || personal === null ? null : Math.round((client + business + personal) * 100) / 100, lines };
  });
}
