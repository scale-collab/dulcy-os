// Ledger runs payroll through Wise (Alex 2026-11-30: he pays the same $200 every 2 weeks through Wise).
//
//   1. On the pay date (from 7 AM New York, the hourly agent watch): Ledger posts ONE card in his chat with Alex:
//      amount, recipient, date, and a Pay button. The pay date is the due date of the open PM "payroll" task (Airtable
//      Tasks) or, with PAYROLL_FIRST_DATE, every PAYROLL_EVERY_DAYS (14) from it. One run per date (hq_payroll_runs).
//   2. Only Alex's tap pays (POST /hq/api/chat/sends/<id>/send, owner only). The card says what is missing when the
//      server has no WISE_API_TOKEN / WISE_PAYROLL_RECIPIENT_ID, and the tap then changes nothing.
//   3. The tap: the card draft → sending and the run card → paying are each one atomic UPDATE (a double tap or a retry
//      never pays twice), then Wise: quote → transfer (customerTransactionId = the run's fixed idempotency key, so Wise
//      itself returns the same transfer if it is asked again) → fund it from the Wise balance. The receipt (quote,
//      transfer id, amounts, who tapped, when) is kept on the run.
//   4. Paid → Ledger marks the PM payroll task(s) done (logged and undoable, like an agent's safe write) and says so.
//      A transfer made but not funded is never retried by itself: the card says to fund it in Wise.
// The token is set on the server with `read -s` (never in chat), only ever put in the Authorization header, never
// logged, stored or returned. Tests use a fake payer / fake fetch: no live calls.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient } from '../providers/airtable.js';
import { agentMessageSafe } from './agentMessages.js';
import { TASKS, TF, addDays, nyDate } from './tasks.js';
import { dropTaskCache, openTaskRows } from './myTasks.js';

export type PayrollCfg = Pick<Config, 'wiseApiToken' | 'wiseApiUrl' | 'wiseProfileId' | 'wisePayrollRecipientId' | 'payrollAmount' | 'payrollCurrency' | 'payrollFirstDate' | 'payrollEveryDays' | 'payrollOn'>;
export const PAYROLL = { fromHour: 7, timeoutMs: 20_000, reference: 'Dulcy payroll' } as const;
const PAYROLL_TASK = /\bpayroll\b/i;
const DAY = 86_400_000;

// ---------- what is set up (pure) ----------
/** The env vars Alex still has to set before a tap can pay. Pure. */
export function payrollMissing(cfg: PayrollCfg): string[] {
  const out: string[] = [];
  if (!cfg.wiseApiToken) out.push('WISE_API_TOKEN');
  if (!cfg.wisePayrollRecipientId) out.push('WISE_PAYROLL_RECIPIENT_ID');
  if (!(cfg.payrollAmount > 0)) out.push('PAYROLL_AMOUNT');
  return out;
}
/** The pay dates of the fixed schedule that fall on `today` (PAYROLL_FIRST_DATE + n × every days). Pure. */
export function scheduledToday(cfg: Pick<PayrollCfg, 'payrollFirstDate' | 'payrollEveryDays'>, today: string): boolean {
  if (!cfg.payrollFirstDate) return false;
  const d = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${cfg.payrollFirstDate}T12:00:00Z`)) / DAY);
  return d >= 0 && d % Math.max(1, cfg.payrollEveryDays) === 0;
}
const money = (n: number, cur: string) => `${cur === 'USD' ? '$' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}${cur === 'USD' ? '' : ` ${cur}`}`;
const dayLabel = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

export interface PayrollPayload {
  kind: 'payroll'; runDate: string; amount: number; currency: string; recipientId: string; to: string;
  taskIds: string[]; taskName: string; missing: string[];
  /** The send card is shared with emails: these keep its shape readable (subject = the line on the card). */
  subject: string; body: string;
}

/** Ledger's message with the card. Pure. */
export function payrollCardText(p: Pick<PayrollPayload, 'amount' | 'currency' | 'to' | 'runDate' | 'taskName' | 'missing'>, copies: number): string {
  const lines = [
    `Payroll is due today (${dayLabel(p.runDate)}): **${money(p.amount, p.currency)} to ${p.to}** via Wise.`,
    `- Tap **Pay** in the card and I send it through Wise, once. Nothing goes out before your tap.`,
    p.taskName ? `- After it's paid I mark "${p.taskName}" done in the PM tasks${copies > 1 ? ` (all ${copies} copies)` : ''}.` : '',
    p.missing.length ? `- Can't pay from here yet: set ${p.missing.join(' and ')} on the server (\`read -s\`, never in chat). Then tap Pay.` : '',
    '- Already paid it yourself? Tap Cancel and tell me; I\'ll mark the task done.',
  ];
  return lines.filter(Boolean).join('\n');
}

// ---------- Wise ----------
export interface WiseSend { amount: number; currency: string; recipientId: string; reference: string; idempotencyKey: string }
export interface WiseReceipt { profileId: string; quoteId: string; transferId: string; sourceAmount: number; sourceCurrency: string; targetAmount: number | null; targetCurrency: string; fee: number | null; transferStatus: string; funded: boolean; fundingStatus: string }
/** A Wise call failed. transferId: a transfer exists (made, not funded) → never retried by itself. */
export class WiseError extends Error { constructor(message: string, readonly transferId: string | null = null, readonly status = 0) { super(message); } }
export interface WisePayer { send(x: WiseSend): Promise<WiseReceipt>; recipientName?(id: string): Promise<string> }

let wiseFetch: typeof fetch | undefined;
/** Tests swap the fetch (no live calls). */
export function _setWiseFetch(f: typeof fetch | undefined): void { wiseFetch = f; }

/** The Wise API client (quote → transfer → fund). Null without WISE_API_TOKEN. */
export function wisePayer(cfg: PayrollCfg): WisePayer | null {
  const token = cfg.wiseApiToken;
  if (!token) return null;
  const base = cfg.wiseApiUrl.replace(/\/+$/, '');
  const clean = (s: string) => s.split(token).join('[token]').replace(/\s+/g, ' ').slice(0, 300);
  async function call(method: 'GET' | 'POST', path: string, body?: unknown, transferId: string | null = null): Promise<any> {
    let res: Response;
    try {
      res = await (wiseFetch ?? fetch)(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(PAYROLL.timeoutMs),
      });
    } catch (e) { throw new WiseError(`Wise did not answer (${clean(String((e as Error).message ?? e))})`, transferId); }
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) throw new WiseError(`Wise refused the token (HTTP ${res.status}). Check WISE_API_TOKEN${path.includes('/payments') ? '; funding by API may need Wise\'s extra approval: fund it in the Wise app' : ''}.`, transferId, res.status);
    if (!res.ok) throw new WiseError(`Wise said no (HTTP ${res.status} on ${path.replace(/\d{3,}/g, '…')}): ${clean(text)}`, transferId, res.status);
    try { return text ? JSON.parse(text) : {}; } catch { throw new WiseError('Wise answered with something that is not JSON', transferId); }
  }
  let profile = cfg.wiseProfileId ?? '';
  const profileId = async () => {
    if (profile) return profile;
    const list = await call('GET', '/v1/profiles');
    const p = (Array.isArray(list) ? list : []).find((x: any) => String(x?.type).toLowerCase() === 'business') ?? (Array.isArray(list) ? list[0] : null);
    if (!p?.id) throw new WiseError('no Wise profile on this token (set WISE_PROFILE_ID)');
    return (profile = String(p.id));
  };
  return {
    async recipientName(id) {
      const a = await call('GET', `/v1/accounts/${encodeURIComponent(id)}`);
      return String(a?.accountHolderName ?? a?.name?.fullName ?? '').trim();
    },
    async send(x) {
      const pid = await profileId();
      const acct = await call('GET', `/v1/accounts/${encodeURIComponent(x.recipientId)}`);
      const targetCurrency = String(acct?.currency ?? x.currency).toUpperCase();
      const q = await call('POST', `/v3/profiles/${pid}/quotes`, { sourceCurrency: x.currency, targetCurrency, sourceAmount: x.amount, targetAccount: Number(x.recipientId) });
      if (!q?.id) throw new WiseError('Wise gave no quote');
      const t = await call('POST', '/v1/transfers', { targetAccount: Number(x.recipientId), quoteUuid: String(q.id), customerTransactionId: x.idempotencyKey, details: { reference: x.reference.slice(0, 35) } });
      if (!t?.id) throw new WiseError('Wise made no transfer');
      const transferId = String(t.id);
      const pay = await call('POST', `/v3/profiles/${pid}/transfers/${transferId}/payments`, { type: 'BALANCE' }, transferId);
      const fundingStatus = String(pay?.status ?? '');
      if (fundingStatus && fundingStatus !== 'COMPLETED') throw new WiseError(`Wise did not fund the transfer (${fundingStatus}${pay?.errorCode ? `: ${pay.errorCode}` : ''})`, transferId);
      const opt = Array.isArray(q.paymentOptions) ? q.paymentOptions.find((o: any) => o?.payIn === 'BALANCE') ?? q.paymentOptions[0] : null;
      return {
        profileId: pid, quoteId: String(q.id), transferId, sourceAmount: x.amount, sourceCurrency: x.currency,
        targetAmount: Number.isFinite(Number(t.targetValue ?? q.targetAmount)) ? Number(t.targetValue ?? q.targetAmount) : null, targetCurrency,
        fee: Number.isFinite(Number(opt?.fee?.total)) ? Number(opt.fee.total) : null, transferStatus: String(t.status ?? ''), funded: true, fundingStatus: fundingStatus || 'COMPLETED',
      };
    },
  };
}

// ---------- the card (hourly watch) ----------
export interface PayrollWatchDeps { payer?: WisePayer | null; post?: typeof agentMessageSafe }
const nyHour = (d: Date) => Number(d.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false })) % 24;

/**
 * Once an hour from 7 AM New York: today's payroll run, if it is due and has no card yet → one Ledger card for the
 * owner(s). Returns the run date posted ('' = nothing). Never pays anything.
 */
export async function ledgerPayrollWatch(db: Db, cfg: PayrollCfg, at: Pick<AirtableClient, 'list'> | null, now = new Date(), deps: PayrollWatchDeps = {}): Promise<string> {
  if (!cfg.payrollOn || nyHour(now) < PAYROLL.fromHour) return '';
  const today = nyDate(now);
  const tasks = at ? (await openTaskRows(at)).filter((t) => t.money && PAYROLL_TASK.test(t.name) && t.due === today) : [];
  if (!tasks.length && !scheduledToday(cfg, today)) return '';
  const missing = payrollMissing(cfg);
  const payer = deps.payer !== undefined ? deps.payer : wisePayer(cfg);
  let to = '';
  if (cfg.wisePayrollRecipientId && payer?.recipientName) to = await payer.recipientName(cfg.wisePayrollRecipientId).catch(() => '');
  const recipientId = cfg.wisePayrollRecipientId ?? '';
  to = to || (recipientId ? `Wise recipient #${recipientId}` : 'the payroll recipient (UNKNOWN: set WISE_PAYROLL_RECIPIENT_ID)');
  // One run per pay date, ever: the row is made first; only the call that made it posts the card.
  const made = await db.query(`INSERT INTO hq_payroll_runs (run_date, amount, currency, recipient_id, recipient_name, task_ids, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (run_date) DO NOTHING RETURNING run_date`,
    [today, cfg.payrollAmount, cfg.payrollCurrency, recipientId, to.slice(0, 120), tasks.map((t) => t.id), randomUUID()]);
  if (!made.rowCount) return '';
  const taskName = tasks[0]?.name ?? '';
  const payload: PayrollPayload = {
    kind: 'payroll', runDate: today, amount: cfg.payrollAmount, currency: cfg.payrollCurrency, recipientId, to, taskIds: tasks.map((t) => t.id), taskName, missing,
    subject: `Payroll ${money(cfg.payrollAmount, cfg.payrollCurrency)} to ${to}`, body: `Pay ${money(cfg.payrollAmount, cfg.payrollCurrency)} to ${to} via Wise on ${today}.`,
  };
  const post = deps.post ?? agentMessageSafe;
  const posted = await post(db, 'Ledger', payrollCardText(payload, tasks.length), { kind: 'needs_you', link: 'needs', dedupeKey: `payroll:${today}`, send: { channel: 'wise', payload: payload as unknown as Record<string, unknown> } }, now);
  const send = (await db.query(`SELECT id FROM hq_chat_sends WHERE channel='wise' AND payload->>'runDate'=$1 ORDER BY id LIMIT 1`, [today])).rows[0];
  if (send) await db.query(`UPDATE hq_payroll_runs SET send_id=$2 WHERE run_date=$1`, [today, send.id]);
  return posted.length ? today : '';
}

// ---------- Alex's tap ----------
export interface PayDeps { payer?: WisePayer | null; at?: Pick<AirtableClient, 'update'> | null; post?: typeof agentMessageSafe }
export interface PayResult { status: number; error?: string }

/**
 * Alex's tap on Pay. Pays at most once per pay date: card draft → sending (atomic), run card → paying (atomic), then
 * Wise with the run's fixed idempotency key. Nothing set up → 400 and nothing changes.
 */
export async function payPayrollCard(db: Db, cfg: PayrollCfg, sendId: number, by: string, deps: PayDeps = {}): Promise<PayResult> {
  const card = (await db.query(`SELECT id, status, payload FROM hq_chat_sends WHERE id=$1 AND channel='wise'`, [sendId])).rows[0];
  if (!card) return { status: 404, error: 'no such payroll card' };
  const p = card.payload as PayrollPayload;
  const run = (await db.query(`SELECT * FROM hq_payroll_runs WHERE run_date=$1`, [p.runDate])).rows[0];
  if (!run) return { status: 404, error: 'no payroll run for this card' };
  if (run.status === 'paid') return { status: 409, error: `already paid on ${new Date(run.paid_at).toISOString().slice(0, 10)} (Wise transfer #${run.transfer_id})` };
  if (card.status !== 'draft') return { status: 409, error: `this payroll card is already ${card.status}` };
  const missing = payrollMissing(cfg);
  if (missing.length) return { status: 400, error: `Can't pay yet: set ${missing.join(' and ')} on the server, then tap Pay again.` };
  const payer = deps.payer !== undefined ? deps.payer : wisePayer(cfg);
  if (!payer) return { status: 400, error: 'Can\'t pay yet: set WISE_API_TOKEN on the server, then tap Pay again.' };
  const claimed = await db.query(`UPDATE hq_chat_sends SET status='sending', decided_by=$2, decided_at=now() WHERE id=$1 AND status='draft'`, [sendId, by.slice(0, 80)]);
  if (!claimed.rowCount) return { status: 409, error: 'this payroll is already being paid' };
  const runClaim = await db.query(`UPDATE hq_payroll_runs SET status='paying', paid_by=$2, tries=tries+1 WHERE run_date=$1 AND status='card' RETURNING idempotency_key, amount, currency, recipient_id`, [p.runDate, by.slice(0, 80)]);
  if (!runClaim.rowCount) {
    await db.query(`UPDATE hq_chat_sends SET status='failed', result=$2 WHERE id=$1`, [sendId, `not paid: this pay date is already ${run.status}`]);
    return { status: 409, error: `this pay date is already ${run.status}` };
  }
  const r = runClaim.rows[0];
  // Pay exactly what the run says (the card's payload cannot change the amount or the recipient).
  const x: WiseSend = { amount: Number(r.amount), currency: String(r.currency), recipientId: String(r.recipient_id), reference: `${PAYROLL.reference} ${p.runDate}`, idempotencyKey: String(r.idempotency_key) };
  try {
    const receipt = await payer.send(x);
    await db.query(`UPDATE hq_payroll_runs SET status='paid', paid_at=now(), transfer_id=$2, receipt=$3, error=NULL WHERE run_date=$1`, [p.runDate, receipt.transferId, JSON.stringify(receipt)]);
    await db.query(`UPDATE hq_chat_sends SET status='sent', result=$2 WHERE id=$1`, [sendId, `paid: Wise transfer #${receipt.transferId}`]);
    await afterPaid(db, cfg, p, receipt, by, deps);
    return { status: 200 };
  } catch (e) {
    const err = e instanceof WiseError ? e : new WiseError(String((e as Error)?.message ?? e).slice(0, 300));
    if (err.transferId) {
      // A transfer exists but is not funded: never retried by itself (it would risk a second payment).
      const msg = `Wise transfer #${err.transferId} was made but not funded: ${err.message} Fund it in the Wise app; I won't retry it.`;
      await db.query(`UPDATE hq_payroll_runs SET status='failed', transfer_id=$2, error=$3 WHERE run_date=$1`, [p.runDate, err.transferId, msg.slice(0, 500)]);
      await db.query(`UPDATE hq_chat_sends SET status='failed', result=$2 WHERE id=$1`, [sendId, msg.slice(0, 300)]);
      return { status: 200 };
    }
    // Nothing was made (or Wise will return the same transfer for the same key): back to the card, Alex may tap again.
    await db.query(`UPDATE hq_payroll_runs SET status='card', error=$2 WHERE run_date=$1`, [p.runDate, err.message.slice(0, 500)]);
    await db.query(`UPDATE hq_chat_sends SET status='draft', result=$2, decided_by=NULL, decided_at=NULL WHERE id=$1`, [sendId, `Last try did not pay: ${err.message}`.slice(0, 300)]);
    return { status: 502, error: `Not paid: ${err.message}` };
  }
}

/** Paid: mark the PM payroll task(s) done (logged, undoable) and Ledger says so in chat. Never throws. */
async function afterPaid(db: Db, cfg: PayrollCfg, p: PayrollPayload, receipt: WiseReceipt, by: string, deps: PayDeps): Promise<void> {
  const done: string[] = [];
  const at = deps.at ?? null;
  for (const id of p.taskIds ?? []) {
    if (!at || !/^rec[A-Za-z0-9]{14}$/.test(id)) continue;
    try {
      await at.update(TASKS, id, { [TF.status]: 'Done', [TF.stage]: 'Completed' });
      await db.query(`INSERT INTO hq_agent_writes (agent, by_name, action, target, label, before, after, undo) VALUES ('Ledger',$1,'pm_task_done',$2,$3,$4,$5,$6)`,
        [by.slice(0, 80), `airtable:${TASKS}/${id}`, p.taskName || 'payroll task', JSON.stringify({ [TF.status]: null }), JSON.stringify({ [TF.status]: 'Done', [TF.stage]: 'Completed' }), JSON.stringify({ kind: 'airtable', table: TASKS, record: id, fields: { [TF.status]: 'In Progress', [TF.stage]: null } })]);
      done.push(id);
    } catch { /* the payment stands; the task stays for Alex */ }
  }
  if (done.length) dropTaskCache();
  await db.query(`UPDATE hq_payroll_runs SET tasks_done=$2 WHERE run_date=$1`, [p.runDate, done]);
  const line = `Paid: ${money(receipt.sourceAmount, receipt.sourceCurrency)} to ${p.to} via Wise (transfer #${receipt.transferId}${receipt.targetAmount !== null && receipt.targetCurrency !== receipt.sourceCurrency ? `, they get ${money(receipt.targetAmount, receipt.targetCurrency)}` : ''}).`;
  const tasks = p.taskIds?.length ? (done.length === p.taskIds.length ? `- Marked "${p.taskName}" done in the PM tasks${done.length > 1 ? ` (${done.length} copies)` : ''}.` : `- Couldn't mark "${p.taskName}" done (${p.taskIds.length - done.length} left): tick it in HQ.`) : '';
  const next = cfg.payrollFirstDate ? `- Next payroll: ${dayLabel(addDays(p.runDate, cfg.payrollEveryDays))}.` : '';
  await (deps.post ?? agentMessageSafe)(db, 'Ledger', [line, tasks, next].filter(Boolean).join('\n'), { kind: 'update', link: 'needs', dedupeKey: `payroll-paid:${p.runDate}` }).catch(() => []);
}

/** Cancel on the card: the run is cancelled too (Alex paid it himself, or skips it). */
export async function cancelPayrollRun(db: Db, sendId: number): Promise<void> {
  const card = (await db.query(`SELECT payload FROM hq_chat_sends WHERE id=$1 AND channel='wise'`, [sendId])).rows[0];
  if (card) await db.query(`UPDATE hq_payroll_runs SET status='cancelled' WHERE run_date=$1 AND status='card'`, [card.payload.runDate]);
}

/** The run behind a card, for the card's screen (no secrets). */
export async function payrollRunView(db: Db, runDate: string) {
  const r = (await db.query(`SELECT run_date::text AS run_date, amount, currency, recipient_name, status, transfer_id, paid_at, paid_by, error, tasks_done FROM hq_payroll_runs WHERE run_date=$1`, [runDate])).rows[0];
  return r ? { date: r.run_date, amount: Number(r.amount), currency: r.currency, to: r.recipient_name, status: r.status, transferId: r.transfer_id, paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null, paidBy: r.paid_by, error: r.error, tasksDone: r.tasks_done ?? [] } : null;
}
