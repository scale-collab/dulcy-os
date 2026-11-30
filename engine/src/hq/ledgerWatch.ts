// Ledger watches the money (Alex 2026-11-30: "Ledger, money only: a new invoice, a payment received, a client not
// paying or overdue, a failed charge"). Every 15 minutes with LEDGER=on and Xero connected, read only:
//   • sales invoices (ACCREC) changed since the last look (minus a day): a NEW invoice (sent / approved), a PAYMENT
//     received (the amount paid went up, or it is paid);
//   • sales invoices past due with money still owed: OVERDUE (once per invoice).
// Each event is told once ever (hq_push_seen "xinv:<invoice>:<event>"); the first look only records. All of one look's
// events come as ONE Ledger message (owner only). Anything else Ledger sees is not a chat message (watches.ts
// ledgerImportance). A failed card charge is not visible here: Xero has no failed charges and no payment processor is
// connected to the engine (UNKNOWN; listed on Ledger's page as not watched).
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { agentMessageSafe } from './agentMessages.js';
import { claimItem, getWatchState, ledgerImportance, markSeen, setWatchState, type LedgerEvent } from './watches.js';

export const LEDGER_WATCH = { everyMs: 15 * 60_000, lookBackMs: 86_400_000, maxLines: 15 } as const;
const NAME = 'ledger-money';

export interface MoneyInvoice { id: string; number: string; contact: string; total: number; amountDue: number; amountPaid: number; status: string; dueMs: number; currency: string }
export interface MoneyReader { changedSince(ms: number): Promise<MoneyInvoice[]>; overdue(nowMs: number): Promise<MoneyInvoice[]> }
export interface MoneyEvent { key: string; kind: LedgerEvent; inv: MoneyInvoice }

const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
/** Xero JSON date ("/Date(1764000000000+0000)/" or ISO) → ms. Pure. */
export const xeroMs = (x: unknown): number => { const m = /\/Date\((-?\d+)/.exec(String(x ?? '')); return m ? Number(m[1]) : Date.parse(String(x ?? '')) || 0; };
export const toInvoice = (i: any): MoneyInvoice => ({
  id: String(i?.InvoiceID ?? ''), number: String(i?.InvoiceNumber ?? ''), contact: String(i?.Contact?.Name ?? 'unknown'), total: num(i?.Total), amountDue: num(i?.AmountDue), amountPaid: num(i?.AmountPaid),
  status: String(i?.Status ?? ''), dueMs: xeroMs(i?.DueDateString ?? i?.DueDate), currency: String(i?.CurrencyCode ?? 'USD'),
});

/** The money events an invoice shows now (keys say which; a key already told is never told again). Pure. */
export function moneyEvents(inv: MoneyInvoice, nowMs: number): MoneyEvent[] {
  const out: MoneyEvent[] = [];
  if (!inv.id) return out;
  if (['AUTHORISED', 'SUBMITTED', 'PAID'].includes(inv.status)) out.push({ key: `xinv:${inv.id}:new`, kind: 'invoice_new', inv });
  if (inv.amountPaid > 0) out.push({ key: `xinv:${inv.id}:paid:${inv.amountPaid.toFixed(2)}`, kind: 'payment_received', inv });
  if (inv.status === 'AUTHORISED' && inv.amountDue > 0 && inv.dueMs && inv.dueMs < nowMs - 86_400_000) out.push({ key: `xinv:${inv.id}:overdue`, kind: 'overdue', inv });
  return out;
}

const money = (x: number, cur: string) => `${cur === 'USD' ? '$' : `${cur} `}${Math.round(x * 100) / 100 === Math.round(x) ? Math.round(x).toLocaleString('en-US') : x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** One line per event. Pure. */
export function moneyLine(e: MoneyEvent, nowMs: number): string {
  const i = e.inv;
  const ref = i.number ? `invoice ${i.number}` : 'an invoice';
  if (e.kind === 'invoice_new') return `- **New invoice:** ${i.contact}, ${ref}, ${money(i.total, i.currency)}${i.dueMs ? `, due ${new Date(i.dueMs).toISOString().slice(0, 10)}` : ''}.`;
  if (e.kind === 'payment_received') return `- **Payment received:** ${i.contact} paid ${ref}${i.amountDue > 0 ? ` in part (${money(i.amountPaid, i.currency)} paid, ${money(i.amountDue, i.currency)} still due)` : ` (${money(i.total, i.currency)}, paid in full)`}.`;
  return `- **Overdue:** ${i.contact}, ${ref}: ${money(i.amountDue, i.currency)} owed, ${Math.floor((nowMs - i.dueMs) / 86_400_000)} days late.`;
}

export function defaultMoneyReader(db: Db, cfg: Config): MoneyReader | null {
  if (!cfg.ledgerOn || !cfg.xeroClientId || !cfg.xeroClientSecret) return null;
  const ymd = (ms: number) => { const d = new Date(ms); return `DateTime(${d.getUTCFullYear()},${d.getUTCMonth() + 1},${d.getUTCDate()})`; };
  const x = async () => (await import('../providers/xero.js')).createXeroClient(db, cfg);
  return {
    async changedSince(ms) { return (await (await x()).pages('Invoices', 'Invoices', { where: `Type=="ACCREC" AND UpdatedDateUTC>=${ymd(ms)}`, summaryOnly: 'true' }, 3)).map(toInvoice); },
    async overdue(nowMs) { return (await (await x()).pages('Invoices', 'Invoices', { where: `Type=="ACCREC" AND Status=="AUTHORISED" AND AmountDue>0 AND DueDate<${ymd(nowMs - 86_400_000)}`, summaryOnly: 'true' }, 3)).map(toInvoice); },
  };
}

/** One look. Returns how many events were told. Read only on Xero; one chat message at most. */
export async function ledgerMoneyWatch(db: Db, cfg: Config, deps: { reader?: MoneyReader | null } = {}, now = new Date()): Promise<{ first: boolean; events: number; messages: number }> {
  const reader = deps.reader !== undefined ? deps.reader : defaultMoneyReader(db, cfg);
  const out = { first: false, events: 0, messages: 0 };
  if (!reader) return out;
  const st = await getWatchState(db, NAME);
  const since = Number(st?.cursor) || 0;
  try {
    const nowMs = now.getTime();
    const changed = await reader.changedSince(since ? since - LEDGER_WATCH.lookBackMs : nowMs - 60 * 86_400_000);
    const overdue = await reader.overdue(nowMs);
    const byId = new Map([...changed, ...overdue].map((i) => [i.id, i]));
    const events = [...byId.values()].flatMap((i) => moneyEvents(i, nowMs)).filter((e) => ledgerImportance(e.kind).post);
    if (!since) {
      await markSeen(db, events.map((e) => e.key), now);
      await setWatchState(db, NAME, { cursor: String(nowMs) }, now);
      out.first = true;
      return out;
    }
    const fresh: MoneyEvent[] = [];
    for (const e of events) if (await claimItem(db, e.key, now)) fresh.push(e);
    // A new invoice that is already paid: only the payment is told.
    const told = fresh.filter((e) => !(e.kind === 'invoice_new' && fresh.some((f) => f.kind === 'payment_received' && f.inv.id === e.inv.id && f.inv.amountDue === 0)));
    out.events = told.length;
    if (told.length) {
      const order: LedgerEvent[] = ['overdue', 'payment_received', 'invoice_new', 'charge_failed'];
      told.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
      const lines = told.slice(0, LEDGER_WATCH.maxLines).map((e) => moneyLine(e, nowMs));
      const more = told.length > LEDGER_WATCH.maxLines ? `\n- and ${told.length - LEDGER_WATCH.maxLines} more (Finances).` : '';
      const posted = await agentMessageSafe(db, 'Ledger', `Money update from Xero:\n\n${lines.join('\n')}${more}`, {
        kind: told.some((e) => e.kind === 'overdue') ? 'needs_you' : 'update', link: 'finances', dedupeKey: `ledger-money:${createHash('sha1').update(told.map((e) => e.key).sort().join(',')).digest('hex')}`,
      }, now);
      out.messages = posted.length ? 1 : 0;
    }
    await setWatchState(db, NAME, { cursor: String(nowMs) }, now);
  } catch (e) {
    await setWatchState(db, NAME, { error: String((e as Error).message ?? e) }, now);
    throw e;
  }
  return out;
}
