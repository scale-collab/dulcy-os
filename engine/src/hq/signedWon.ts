// Signed contract = Won in Close AND in Airtable Sales Data, always the same (Alex 2026-11-29: "when a contract
// gets signed, it updates Close won, and that should have updated Airtable"). RULES.md 2026-11-29.
//   - The signal: HQ's own contract status (hq/sales.ts): a Dulcy Sign contract Completed, or an old SignWell /
//     PandaDoc agreement completed (New Client Intake). Test contracts never count.
//   - Close: the contract's Close Opportunity ID, else the one open opportunity of its Close lead (the contract's
//     Close Lead ID, else the one lead with the signer's email). Its status is set to the Won status of its own
//     pipeline (providers/close.ts markOpportunityWon: status_id only). Never guessed: no lead, two leads, two open
//     opportunities, a Lost one, or no single Won status = skipped with why.
//   - Airtable: the deal's Sales Data row gets the Won fields (wonSync.wonPatch: Stage Won, Deal Closed?, Deal Closed
//     Date = the signing day, Offer Amount only when empty), nothing else.
//   - One step, idempotent: both sides in the same run of sales.won_sync; each side is written only when it is not
//     Won yet; every result is kept in hq_signed_won (a side that is done is never touched again; a skipped one is
//     looked at again after a day). Dry run ("would mark Won") unless sales.won_sync is in LIVE_STAGES.
//   - catch-up (hq/salesHistory.ts wonCandidates / markWonBulk): the round-9 "Mark past deals Won" lists the
//     mismatches either way and, on Alex's confirm, sets Won on whichever side is missing it (Close included).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { CloseClient, CloseLeadDetail, CloseOpportunity, ClosePipeline } from '../providers/close.js';
import { logActivity } from '../activity.js';
import type { Deal } from './sales.js';
import { matchSalesRow, salesRowOf, wonPatch, type SalesRow, type WonChange } from './wonSync.js';

export const SIGNED_WON = { lookbackDays: 120, maxPerRun: 15, retrySkippedMs: 24 * 3_600_000 } as const;
const DAY = 86_400_000;

// ---------- pure parts ----------
export interface SignedItem { agreementId: string; label: string; company: string; email: string; signedDay: string; closeLead: string; closeOpp: string; salesRec: string; monthly: number | null }
/** Deals whose contract is signed (HQ's contract status; tests left out), signed in the last `days`. Pure. */
export function signedItems(deals: Pick<Deal, 'agreement' | 'agreements' | 'signedDay' | 'company' | 'name' | 'email' | 'closeLead' | 'salesRec' | 'money'>[], today: string, days: number = SIGNED_WON.lookbackDays): SignedItem[] {
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  return deals.filter((d) => d.agreement?.state === 'signed' && !d.agreement.test && d.signedDay && d.signedDay >= from).map((d) => ({
    agreementId: d.agreement!.id, label: d.company || d.name || d.email || d.agreement!.title, company: d.company || d.agreement!.company, email: d.email || d.agreement!.email,
    signedDay: d.signedDay, closeLead: d.closeLead || d.agreement!.closeLead, closeOpp: d.agreements.map((a) => a.closeOpp ?? '').find(Boolean) ?? '',
    salesRec: d.salesRec, monthly: d.money?.monthly ?? null,
  }));
}

export type ClosePlan =
  | { kind: 'already'; opp: CloseOpportunity; note: string }
  | { kind: 'mark'; opp: CloseOpportunity; statusId: string; statusLabel: string; note: string }
  | { kind: 'skip'; note: string };
const newest = (xs: CloseOpportunity[]) => [...xs].sort((a, b) => (b.updated || b.created).localeCompare(a.updated || a.created))[0];
/**
 * Which Close opportunity becomes Won, and with which status. oppId = the contract's own Close opportunity (only
 * that one is looked at). Otherwise: a Won one = already; else exactly one open one; its pipeline's single Won
 * status (or the one labelled "Won"). Never guessed. Pure.
 */
export function closeWonPlan(opps: CloseOpportunity[], pipelines: ClosePipeline[], oppId = ''): ClosePlan {
  let xs = opps;
  if (oppId) {
    const own = opps.find((o) => o.id === oppId);
    if (!own) return { kind: 'skip', note: `The contract's Close opportunity ${oppId} is not on its Close lead.` };
    xs = [own];
    if (own.statusType === 'lost') return { kind: 'skip', note: `The contract's Close opportunity is "${own.status || 'Lost'}": not changed (a person decides).` };
  }
  const won = xs.filter((o) => o.statusType === 'won');
  if (won.length) return { kind: 'already', opp: newest(won), note: `Already Won in Close ("${newest(won).status || 'Won'}").` };
  const open = xs.filter((o) => o.statusType === 'active');
  if (!open.length) return { kind: 'skip', note: xs.length ? `No open opportunity in Close (${xs.map((o) => `"${o.status || o.statusType}"`).join(', ')}): not changed.` : 'The Close lead has no opportunity.' };
  if (open.length > 1) return { kind: 'skip', note: `${open.length} open opportunities on the Close lead: not guessed (set the contract's Close Opportunity ID).` };
  const opp = open[0];
  const pipe = pipelines.find((p) => p.id === opp.pipelineId) ?? (pipelines.length === 1 ? pipelines[0] : undefined);
  if (!pipe) return { kind: 'skip', note: "The opportunity's Close pipeline was not found." };
  const wons = pipe.statuses.filter((s) => s.type === 'won');
  const pick = wons.length === 1 ? wons[0] : wons.filter((s) => /^won$/i.test(s.label.trim())).length === 1 ? wons.find((s) => /^won$/i.test(s.label.trim())) : undefined;
  if (!pick) return { kind: 'skip', note: wons.length ? `${wons.length} Won statuses in the "${pipe.name}" pipeline: not guessed.` : `The "${pipe.name}" pipeline has no Won status.` };
  return { kind: 'mark', opp, statusId: pick.id, statusLabel: pick.label, note: `"${opp.status || 'open'}" → "${pick.label}" (${pipe.name}).` };
}

export type SalesPlan =
  | { kind: 'already'; row: SalesRow; note: string }
  | { kind: 'mark'; row: SalesRow; fields: Record<string, unknown>; changes: WonChange[]; note: string }
  | { kind: 'skip'; note: string };
/** The Sales Data side: the deal's own row (else matched by email, then company; never guessed) → the missing Won fields. Pure. */
export function salesWonPlan(item: Pick<SignedItem, 'salesRec' | 'company' | 'label' | 'email' | 'signedDay' | 'monthly'>, rows: SalesRow[], opp?: Pick<CloseOpportunity, 'value' | 'valuePeriod'> | null): SalesPlan {
  let row = item.salesRec ? rows.find((r) => r.id === item.salesRec) : undefined;
  let how = 'the deal\'s own Sales Data row';
  if (!row) {
    const m = matchSalesRow({ name: item.company || item.label, emails: item.email ? [item.email] : [] }, rows);
    if (m.kind !== 'match') return { kind: 'skip', note: m.note };
    row = m.row; how = m.note;
  }
  const value = opp && opp.value !== null && opp.value > 0 ? { value: opp.value, valuePeriod: opp.valuePeriod } : { value: item.monthly, valuePeriod: 'monthly' };
  const p = wonPatch(row, { won: item.signedDay, ...value });
  if (!p.changes.length) return { kind: 'already', row, note: `"${row.label}" is already Won in Sales Data.` };
  return { kind: 'mark', row, fields: p.fields, changes: p.changes, note: `${how}${p.notes.length ? ` ${p.notes.join(' ')}` : ''}` };
}

/** The Close lead of a signed deal: the contract's lead, else the one lead with the signer's email. */
export async function closeLeadOf(close: Pick<CloseClient, 'leadDetail' | 'leadsByEmail'>, item: Pick<SignedItem, 'closeLead' | 'email'>): Promise<{ lead: CloseLeadDetail | null; note: string }> {
  if (item.closeLead) {
    const lead = await close.leadDetail(item.closeLead);
    return { lead, note: lead ? '' : `The contract's Close lead ${item.closeLead} could not be read.` };
  }
  if (!item.email) return { lead: null, note: 'No Close lead on the contract and no signer email to find it.' };
  const leads = await close.leadsByEmail(item.email);
  if (leads.length !== 1) return { lead: null, note: leads.length ? `${leads.length} Close leads have ${item.email}: not guessed.` : `No Close lead has ${item.email}.` };
  const lead = await close.leadDetail(leads[0].id);
  return { lead, note: lead ? '' : `The Close lead ${leads[0].id} could not be read.` };
}

// ---------- the step ----------
export type SideState = 'done' | 'already' | 'planned' | 'skipped' | 'failed';
export interface SignedWonDeps {
  db: Db; cfg: Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>;
  close: Pick<CloseClient, 'leadDetail' | 'leadsByEmail' | 'pipelines' | 'markOpportunityWon'>;
  items: SignedItem[]; salesRecs: AirtableRecord[]; live: boolean; jobId?: number; now?: number;
  /** The writes (the stage runs them as receipted calls). */
  writeClose: (oppId: string, statusId: string, key: string) => Promise<void>;
  writeSales: (recordId: string, fields: Record<string, unknown>, key: string) => Promise<void>;
  activityAt?: Parameters<typeof logActivity>[2];
}
export interface SignedWonResult { read: number; done: number; planned: number; already: number; skipped: number; failed: number; lines: string[] }
const FINAL = new Set<SideState>(['done', 'already']);

/** One run: every signed contract → Won in Close and in Sales Data (live), or "would mark Won" (dry run). */
export async function signedWonSync(x: SignedWonDeps): Promise<SignedWonResult> {
  const now = x.now ?? Date.now();
  const res: SignedWonResult = { read: x.items.length, done: 0, planned: 0, already: 0, skipped: 0, failed: 0, lines: [] };
  if (!x.items.length) return res;
  const prior = new Map((await x.db.query(`SELECT * FROM hq_signed_won WHERE agreement_id = ANY($1)`, [x.items.map((i) => i.agreementId)])).rows.map((r) => [String(r.agreement_id), r]));
  const rows = x.salesRecs.map(salesRowOf);
  let pipelines: ClosePipeline[] | null = null;
  let worked = 0;
  for (const it of x.items) {
    const p = prior.get(it.agreementId);
    if (p && FINAL.has(p.close_state) && FINAL.has(p.sales_state)) continue;
    if (p && (p.close_state === 'skipped' || p.sales_state === 'skipped') && !['failed', 'planned'].includes(p.close_state) && !['failed', 'planned'].includes(p.sales_state)
      && now - new Date(p.updated_at).getTime() < SIGNED_WON.retrySkippedMs) continue;
    if (worked >= SIGNED_WON.maxPerRun) break;
    worked++;
    const notes: string[] = [];
    // Close.
    let closeState: SideState = p && FINAL.has(p.close_state) ? p.close_state : 'skipped';
    let opp: CloseOpportunity | null = null; let leadId = p?.close_lead ?? '';
    if (!(p && FINAL.has(p.close_state))) {
      try {
        const { lead, note } = await closeLeadOf(x.close, it);
        if (!lead) notes.push(`Close: ${note}`);
        else {
          leadId = lead.id;
          pipelines ??= await x.close.pipelines();
          const plan = closeWonPlan(lead.opportunities, pipelines, it.closeOpp);
          if (plan.kind === 'skip') notes.push(`Close: ${plan.note}`);
          else if (plan.kind === 'already') { closeState = 'already'; opp = plan.opp; notes.push(`Close: ${plan.note}`); }
          else if (!x.live) { closeState = 'planned'; opp = plan.opp; notes.push(`Close: would mark Won ${plan.note}`); }
          else {
            try { await x.writeClose(plan.opp.id, plan.statusId, `signed-won:close:${it.agreementId}:${plan.opp.id}`); closeState = 'done'; opp = plan.opp; notes.push(`Close: marked Won ${plan.note}`); }
            catch (e) { closeState = 'failed'; opp = plan.opp; notes.push(`Close did not take the change: ${String((e as Error).message ?? e).slice(0, 200)}`); }
          }
        }
      } catch (e) { closeState = 'failed'; notes.push(`Close could not be read: ${String((e as Error).message ?? e).slice(0, 200)}`); }
    }
    // Airtable Sales Data.
    let salesState: SideState = p && FINAL.has(p.sales_state) ? p.sales_state : 'skipped';
    let salesRec = p?.sales_rec ?? '';
    if (!(p && FINAL.has(p.sales_state))) {
      const sp = salesWonPlan(it, rows, opp);
      if (sp.kind === 'skip') notes.push(`Sales Data: ${sp.note}`);
      else if (sp.kind === 'already') { salesState = 'already'; salesRec = sp.row.id; }
      else {
        salesRec = sp.row.id;
        const line = sp.changes.map((c) => `${c.field} ${c.from || 'empty'} → ${c.to}`).join(', ');
        if (!x.live) { salesState = 'planned'; notes.push(`Sales Data: would mark Won "${sp.row.label}" (${line})`); }
        else {
          try { await x.writeSales(sp.row.id, sp.fields, `signed-won:sales:${it.agreementId}:${sp.row.id}`); salesState = 'done'; notes.push(`Sales Data: marked Won "${sp.row.label}" (${line})`); }
          catch (e) { salesState = 'failed'; notes.push(`The record did not take the change: ${String((e as Error).message ?? e).slice(0, 200)}`); }
        }
      }
    }
    const note = notes.join(' ').slice(0, 1500);
    await x.db.query(`INSERT INTO hq_signed_won (agreement_id, label, signed_day, close_lead, close_opp, close_state, sales_rec, sales_state, note, job_id, done_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $6 IN ('done','already') AND $8 IN ('done','already') THEN now() END)
      ON CONFLICT (agreement_id) DO UPDATE SET label=EXCLUDED.label, signed_day=EXCLUDED.signed_day, close_lead=EXCLUDED.close_lead, close_opp=EXCLUDED.close_opp,
        close_state=EXCLUDED.close_state, sales_rec=EXCLUDED.sales_rec, sales_state=EXCLUDED.sales_state, note=EXCLUDED.note, job_id=EXCLUDED.job_id,
        done_at=COALESCE(hq_signed_won.done_at, EXCLUDED.done_at), updated_at=now()`,
      [it.agreementId, it.label.slice(0, 200), it.signedDay, leadId, opp?.id ?? p?.close_opp ?? '', closeState, salesRec, salesState, note, x.jobId ?? null]);
    const states = [closeState, salesState];
    if (states.includes('failed')) res.failed++;
    else if (states.includes('skipped')) res.skipped++;
    else if (states.includes('planned')) res.planned++;
    else if (states.includes('done')) res.done++;
    else res.already++;
    res.lines.push(`${it.label}: Close ${closeState}, Sales Data ${salesState}`);
    if (states.includes('done')) {
      await logActivity(x.cfg, {
        event: `Cole: signed contract → Won in Close and Sales Data: ${it.label}`.slice(0, 250), type: 'Step done', agent: 'Cole',
        details: `Signed ${it.signedDay} (contract ${it.agreementId}). ${note}`, jobId: x.jobId,
      }, x.activityAt).catch(() => undefined);
    }
  }
  return res;
}

/** HQ: the signed-contract lines that are not Won on both sides (shown with the won sync). */
export async function signedWonRows(db: Db, limit = 30) {
  const r = await db.query(`SELECT agreement_id, label, signed_day, close_lead, close_opp, close_state, sales_rec, sales_state, note, updated_at FROM hq_signed_won ORDER BY signed_day DESC, agreement_id LIMIT $1`, [limit]);
  return r.rows.map((x) => ({
    agreementId: String(x.agreement_id), label: String(x.label), signedDay: String(x.signed_day), closeState: x.close_state as SideState, salesState: x.sales_state as SideState,
    note: String(x.note), closeUrl: /^lead_[A-Za-z0-9]+$/.test(String(x.close_lead)) ? `https://app.close.com/lead/${x.close_lead}/` : '', updated: new Date(x.updated_at).toISOString(),
  }));
}
