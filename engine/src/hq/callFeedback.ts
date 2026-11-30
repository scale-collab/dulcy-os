// Airtable "Call Feedback", read ONCE for HQ (2026-11-30). Clients (each client's verdict per booked call, every row
// with a Call Status) and Sales (the last 400 days, rows with no Call Status too) used to read the same table
// separately; now one cached read covers both (the union of their rows and fields) and each takes its part.
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { cachedRead, prime, resetSlot, warmSlot } from './warm.js';

export const CALL_FEEDBACK_T = 'tbljJ0uWryVMuilXn';
/** Every field Clients (CF in clients.ts) and Sales (FF in sales.ts) read. */
export const FEEDBACK_FIELDS = {
  lead: 'fldPDcQp7z50dopLN', status: 'fldXNEJcG9LUnR73H', rating: 'fld1KGADNp3pX2mLi', notes: 'fldZXCeH23P9azJqb', link: 'fldIMEgJzXPjaSCp2',
  emails: 'fldfSyqD5IEoRy2w7', newDate: 'fldsgmVQKkbAoTvsE', salesCreated: 'fld2Vc0nViSuJ0jwb', bison: 'fldiZYJuFW6Sa4wN5', clientsCreated: 'fldKRdKwzeOHvYM7n',
} as const;
/** Sales' window: older rows cannot change today's pipeline. */
export const SALES_FEEDBACK_DAYS = 400;
/** The union of the two reads: Clients' rows (a Call Status) and Sales' rows (created in the last 400 days). */
export const FEEDBACK_FORMULA = `OR({Call Status}!='',IS_AFTER(CREATED_TIME(),DATEADD(TODAY(),-${SALES_FEEDBACK_DAYS},'days')))`;
export const FEEDBACK_CACHE_MS = 60_000;

const s = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
/** Clients' part: rows with a Call Status. Pure. */
export const clientsFeedback = (rows: AirtableRecord[]) => rows.filter((r) => s(r.fields[FEEDBACK_FIELDS.status]) !== '');
/** Sales' part: rows created in the last 400 days (a row without its created time is kept). Pure. */
export function salesFeedback(rows: AirtableRecord[], now = Date.now()): AirtableRecord[] {
  const from = now - SALES_FEEDBACK_DAYS * 86_400_000;
  return rows.filter((r) => !r.createdTime || !(Date.parse(r.createdTime) < from));
}

const w = warmSlot<AirtableRecord[]>();
const read = (at: Pick<HqAirtable, 'list'>) => () => at.list(CALL_FEEDBACK_T, FEEDBACK_FORMULA, Object.values(FEEDBACK_FIELDS), 5000);
/** The one cached read (60 s; longer while HQ's refresher keeps it warm). refresh=true re-reads if older than 10 s. */
export const cachedCallFeedback = (at: Pick<HqAirtable, 'list'>, refresh = false, now = Date.now()) => cachedRead(w, read(at), FEEDBACK_CACHE_MS, 10_000, refresh, now);
export const primeCallFeedback = (at: Pick<HqAirtable, 'list'>) => prime(w, read(at));
export function _resetCallFeedbackCache(): void { resetSlot(w); }
