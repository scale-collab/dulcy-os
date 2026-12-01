// Finances (Alex 2026-12-01): every expense line (Client operations, Business operations, Personal) has an editable
// notes field; Alex types things like "$600 a year, renews 3/1". Kept in the engine DB (hq_expense_notes), keyed by the
// list and the line's name without the old marks (a row number moves when a line is added above it). Owner only (money).
// Ledger writes here too when it changes an estimate (ledgerEstimates.ts), by_name 'Ledger'.
import type { Db } from '../db/pool.js';
import { cleanName, type ExpenseBlock } from './finance.js';

export const EXPENSE_NOTE_MAX = 500;
/** "company:framer ($600/yr)". Pure. */
export const expenseNoteKey = (block: ExpenseBlock, name: string) => `${block}:${cleanName(name).toLowerCase()}`.slice(0, 200);
export interface ExpenseNote { note: string; by: string; at: string }

export async function readExpenseNotes(db: Db): Promise<Map<string, ExpenseNote>> {
  const r = await db.query(`SELECT line_key, note, by_name, updated_at FROM hq_expense_notes`);
  return new Map(r.rows.map((x) => [String(x.line_key), { note: String(x.note), by: String(x.by_name), at: new Date(x.updated_at).toISOString() }]));
}
/** Set a line's note (empty = cleared). Returns the saved note. */
export async function saveExpenseNote(db: Db, block: ExpenseBlock, name: string, note: string, by: string, now = new Date()): Promise<ExpenseNote> {
  const text = String(note ?? '').replace(/\u0000/g, '').trim().slice(0, EXPENSE_NOTE_MAX);
  await db.query(
    `INSERT INTO hq_expense_notes (line_key, block, name, note, by_name, updated_at) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (line_key) DO UPDATE SET note=$4, by_name=$5, updated_at=$6, name=$3`,
    [expenseNoteKey(block, name), block, cleanName(name).slice(0, 120), text, by.slice(0, 80), now]);
  return { note: text, by, at: now.toISOString() };
}
/** Add one line at the top of a line's note (Ledger's changes), keeping what was there. */
export async function prependExpenseNote(db: Db, block: ExpenseBlock, name: string, line: string, by: string, now = new Date()): Promise<void> {
  const cur = (await db.query(`SELECT note FROM hq_expense_notes WHERE line_key=$1`, [expenseNoteKey(block, name)])).rows[0]?.note ?? '';
  await saveExpenseNote(db, block, name, [line, String(cur).trim()].filter(Boolean).join('\n'), by, now);
}
/** POST /finances/expense-note {block, name, note}: checks the input. Pure. */
export function checkExpenseNote(x: any): { error: string } | { block: ExpenseBlock; name: string; note: string } {
  const block = x?.block === 'company' || x?.block === 'personal' ? (x.block as ExpenseBlock) : null;
  if (!block) return { error: 'personal or company?' };
  const name = cleanName(String(x?.name ?? ''));
  if (!name || name.length > 120) return { error: 'which line?' };
  const note = String(x?.note ?? '');
  if (note.length > EXPENSE_NOTE_MAX) return { error: `a note of up to ${EXPENSE_NOTE_MAX} characters` };
  return { block, name, note };
}
