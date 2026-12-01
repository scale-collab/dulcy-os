// Ledger keeps the estimated costs current (Alex 2026-12-01): "when a client goes Inactive or cancels, Ledger updates the
// estimated costs tied to that client. Example: Twenty West's inboxes. When their status goes Inactive, the Cheap Inboxes
// estimate drops by their share." Part of Ledger's watch (agentWatch.ts), once an hour with LEDGER=on:
//   1. Every client's status and its share of the inbox bill: its inboxes (Deliverability) x $2.50 a month (Dulcy's price,
//      the same as profit per client), kept in hq_client_cost_shares while the client is active.
//   2. A client that was active at the last look and is Inactive now: its last known share comes off the company cost
//      line for inboxes (the "Cheap Inboxes" line) once, through the same write as the owner's Edit on Finances; Ledger puts
//      a note on that line ("12/19 Ledger: Twenty West Media went Inactive: −$750 a month (300 inboxes × $2.50)…") and one
//      line in its own chat. Owner only and internal: no Decision card, nothing outside HQ and the cost list.
//   The first look only records (nothing changes). A client that comes back active is tracked again.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { agentMessageSafe } from './agentMessages.js';
import { INBOX_MONTHLY_DEFAULT } from './deliverability.js';
import { PNL_SHEET_ID, PNL_TAB, cleanName, parsePnlSheet, writeExpense, _resetFinanceCache, type PersonalExpense, type SheetsWriter } from './finance.js';
import { prependExpenseNote } from './expenseNotes.js';
import { createSheetsClient } from '../providers/google.js';

export const LEDGER_ESTIMATES = { everyMs: 60 * 60_000 } as const;
export interface ClientShare { key: string; name: string; active: boolean; inboxes: number }
export interface KeptShare { key: string; name: string; active: boolean; inboxes: number; monthly: number; applied: boolean }
export interface Drop { key: string; name: string; inboxes: number; monthly: number }

const r2 = (x: number) => Math.round(x * 100) / 100;
const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: x % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** A client's monthly share of the inbox bill. Pure. */
export const inboxShare = (inboxes: number) => r2(Math.max(0, inboxes) * INBOX_MONTHLY_DEFAULT);
/** The clients that went from active (last look) to inactive (now), not yet taken off, with their last known share. Pure. */
export function wentInactive(kept: KeptShare[], now: ClientShare[]): Drop[] {
  const before = new Map(kept.map((k) => [k.key, k]));
  const out: Drop[] = [];
  for (const c of now) {
    const k = before.get(c.key);
    if (c.active || !k || !k.active || k.applied) continue;
    const inboxes = k.inboxes || c.inboxes; const monthly = k.monthly || inboxShare(c.inboxes);
    if (monthly > 0) out.push({ key: c.key, name: c.name || k.name, inboxes, monthly });
  }
  return out;
}
/** The company cost line the inbox share comes off: "Cheap Inboxes" (else a line about inboxes). Pure. */
export function inboxLine(lines: PersonalExpense[]): PersonalExpense | null {
  const named = (re: RegExp) => lines.find((l) => l.row && l.amount !== null && re.test(cleanName(l.name)));
  return named(/cheap\s*inbox/i) ?? named(/\binbox(es)?\b/i) ?? null;
}
/** "12/19 Ledger: Twenty West Media went Inactive: −$750 a month (300 inboxes × $2.50); Cheap Inboxes $1,200 → $450." Pure. */
export function dropNote(d: Drop, line: { name: string; from: number; to: number } | null, day: string): string {
  const md = `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
  return `${md} Ledger: ${d.name} went Inactive: −${usd(d.monthly)} a month (${d.inboxes} inbox${d.inboxes === 1 ? '' : 'es'} × $${INBOX_MONTHLY_DEFAULT.toFixed(2)})${line ? `; ${cleanName(line.name)} ${usd(line.from)} → ${usd(line.to)}.` : '.'}`;
}

export interface EstimateDeps {
  /** Every client (active and not) with today's inbox count. */
  clients: () => Promise<ClientShare[]>;
  /** The cost list writer (null: the estimate cannot be changed from this server; Ledger says so). */
  sheets: SheetsWriter | null;
}
export function defaultEstimateDeps(at: HqAirtable, db: Db, cfg: Config): EstimateDeps {
  return {
    async clients() {
      const [{ cachedSource, buildClients }, { cachedDeliv, buildDeliverability }, { domainCounts }] = await Promise.all([import('./clients.js'), import('./deliverability.js'), import('./clientProfit.js')]);
      const [src, deliv] = await Promise.all([cachedSource(at, db), cachedDeliv(at, db).then((s) => buildDeliverability(s, cfg))]);
      const counts = domainCounts(deliv.domains);
      return buildClients(src, false).filter((r) => !r.internal).map((r) => ({ key: r.key, name: r.name, active: r.active, inboxes: counts.get(r.key)?.inboxes ?? 0 }));
    },
    sheets: cfg.googleKeyFile ? createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl }) : null,
  };
}

export interface EstimateResult { first: boolean; drops: number; changed: number; messages: number }
/** One look. */
export async function ledgerEstimates(db: Db, deps: EstimateDeps, now = new Date()): Promise<EstimateResult> {
  const out: EstimateResult = { first: false, drops: 0, changed: 0, messages: 0 };
  const rows = await deps.clients();
  const kept: KeptShare[] = (await db.query(`SELECT client_key, name, active, inboxes, monthly, applied_at FROM hq_client_cost_shares`)).rows
    .map((x) => ({ key: String(x.client_key), name: String(x.name), active: x.active === true, inboxes: Number(x.inboxes) || 0, monthly: Number(x.monthly) || 0, applied: !!x.applied_at }));
  out.first = kept.length === 0;
  const drops = out.first ? [] : wentInactive(kept, rows);
  // Remember everyone: an active client's share is refreshed; an inactive one keeps its last known share.
  for (const c of rows) {
    if (c.active) {
      await db.query(`INSERT INTO hq_client_cost_shares (client_key, name, active, inboxes, monthly, seen_at, applied_at, applied_note) VALUES ($1,$2,true,$3,$4,$5,NULL,'')
        ON CONFLICT (client_key) DO UPDATE SET name=$2, active=true, inboxes=$3, monthly=$4, seen_at=$5, applied_at=NULL, applied_note=''`, [c.key, c.name, c.inboxes, inboxShare(c.inboxes), now]);
    } else {
      await db.query(`INSERT INTO hq_client_cost_shares (client_key, name, active, inboxes, monthly, seen_at) VALUES ($1,$2,false,$3,$4,$5)
        ON CONFLICT (client_key) DO UPDATE SET name=$2, active=false, seen_at=$5`, [c.key, c.name, c.inboxes, inboxShare(c.inboxes), now]);
    }
  }
  out.drops = drops.length;
  if (!drops.length) return out;
  const day = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const lines: string[] = [];
  for (const d of drops) {
    let note = ''; let changed: { name: string; from: number; to: number } | null = null; let why = '';
    try {
      if (!deps.sheets) why = 'the cost list cannot be written from this server';
      else {
        const sheet = parsePnlSheet(await deps.sheets.tab(PNL_SHEET_ID, PNL_TAB));
        const line = inboxLine(sheet.company?.lines ?? []);
        if (!line) why = 'no inbox cost line found in the company costs';
        else {
          const to = r2(Math.max(0, (line.amount ?? 0) - d.monthly));
          const r = await writeExpense(deps.sheets, { block: 'company', row: line.row, expectName: line.name, name: cleanName(line.name), amount: to });
          if (r.ok) { changed = { name: line.name, from: line.amount ?? 0, to }; _resetFinanceCache(); out.changed++; }
          else why = r.error ?? 'the cost list refused the change';
        }
      }
    } catch (e) { why = `the cost list refused the change: ${String((e as Error).message ?? e).slice(0, 120)}`; }
    note = dropNote(d, changed, day);
    if (changed) await prependExpenseNote(db, 'company', changed.name, note, 'Ledger', now);
    await db.query(`UPDATE hq_client_cost_shares SET applied_at=$2, applied_note=$3 WHERE client_key=$1`, [d.key, now, changed ? note : `${note} Not changed: ${why}.`]);
    lines.push(changed ? `- ${note}` : `- ${d.name} went Inactive: their inbox share is ${usd(d.monthly)} a month (${d.inboxes} inboxes). I did not change the estimate: ${why}. Lower it on Finances when the inboxes are cancelled.`);
  }
  const posted = await agentMessageSafe(db, 'Ledger', `Estimated costs updated:\n\n${lines.join('\n')}`, { kind: 'update', link: 'finances', dedupeKey: `ledger-estimates:${drops.map((d) => d.key).sort().join(',')}:${day}` }, now);
  out.messages = posted.length ? 1 : 0;
  return out;
}
