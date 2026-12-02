// leadlist-expand-more <lead list rec> [target] (Alex, 2026-11-30, live GMG list recrDyCWeW4DvP2tu: 2,493 usable
// companies, "TAM used up" while ~31,854 companies matched the filters). Grows a list that an earlier expand ended
// short, the normal way:
//   1. (CLI) tunes the saved filters first (leadlist.tune: free counts + small samples, receipts) so the volume
//      comes from the best filter variant;
//   2. presses Expand Companies on the Lead List (Expansion Target + Engine Action; the bridge runs it; never a raw
//      stage or status write). Expand starts straight with the filter search when the lookalikes were already used
//      up, and searches / pays only for NEW companies (the rolling exclusion list);
//   3. when the list belongs to a campaign plan that is past its list steps (verify ... approval 2) or stuck, the
//      plan goes back to "expand" with its ladder re-opened, so the pipeline presses Find Contacts (only the new,
//      not yet searched companies) and Verify and Finalize (only new emails) by itself, then measures again.
// A plan already with the client (client review, approved, building, launching) is never moved; --list-only
// presses Expand on the list alone (then press Find Contacts and Verify and Finalize on the list).
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { F, LEAD_LISTS } from '../airtable/bridge.js';
import { nextRung, type LadderState } from './ladder.js';
import { recordHandoff } from '../hq/handoffs.js';

/** DiscoLike Company plan prices (GUIDE section 6, 2026-11; DiscoLike bills per record: companies, contacts). */
export const USD_PER_1000_COMPANIES = 2;
export const USD_PER_1000_CONTACTS = 10;
/** Plan states whose list steps are finished (or stuck) and can be re-opened for more companies. */
export const REWIND_STATES = ['verify', 'enrich', 'enrich_prompt', 'enrich_run', 'qa', 'approval2', 'approval2_wait', 'copy_rejected', 'stuck'];
/** Plan states still running list steps: wait for them. */
const LIST_RUNNING = ['filters', 'tam', 'sample', 'approval1', 'expand', 'requirements', 'approval_ladder', 'contacts_sample', 'approval_contacts', 'contacts'];

const n = (x: number) => Math.round(x).toLocaleString('en-US');
const num = (v: unknown) => { const x = Number(Array.isArray(v) ? v[0] : v); return Number.isFinite(x) ? x : 0; };
const tamOf = (raw: unknown) => { try { const x = JSON.parse(String(raw ?? '') || '{}'); const c = Number(x?.count); return x?.status === 'complete' && c > 0 ? c : null; } catch { return null; } };

export interface ExpandMoreInfo {
  listRec: string; name: string; target: number; targetWhy: string;
  now: { companies: number; usable: number; tier1: number | null; contacts: number; leads: number };
  matching: number | null; lastStop: string | null; lastMessage: string;
  plan: { id: number; state: string; rewind: boolean } | null;
  blocked: string | null;
  cost: { newCompanies: number; companiesUsd: number; newContacts: number | null; contactsUsd: number | null; expectedLeads: number | null; tuneSamples: number };
}

/** Pure: the cost of growing to the target from the list's own numbers. */
export function expandCost(o: { target: number; usable: number; companies: number; contacts: number; leads: number; matching: number | null; tuneSamples?: number }) {
  const rate = o.companies > 0 ? Math.max(0.3, o.usable / o.companies) : 0.9;
  const needUsable = Math.max(0, o.target - o.usable);
  let newCompanies = Math.ceil(needUsable / rate);
  if (o.matching !== null && o.matching > 0) newCompanies = Math.min(newCompanies, Math.max(0, o.matching - o.companies));
  const newUsable = Math.round(newCompanies * rate);
  const perUsableContacts = o.usable > 0 && o.contacts > 0 ? o.contacts / o.usable : null;
  const perUsableLeads = o.usable > 0 && o.leads > 0 ? o.leads / o.usable : null;
  const newContacts = perUsableContacts === null ? null : Math.round(newUsable * perUsableContacts);
  return {
    newCompanies, companiesUsd: Math.round(newCompanies * USD_PER_1000_COMPANIES) / 1000,
    newContacts, contactsUsd: newContacts === null ? null : Math.round(newContacts * USD_PER_1000_CONTACTS) / 1000,
    expectedLeads: perUsableLeads === null ? null : Math.round(newUsable * perUsableLeads), tuneSamples: o.tuneSamples ?? 0,
  };
}

/** Read the list, its plan and its last expand; work out the target, what blocks, and the cost. Reads only. */
export async function expandMoreInfo(db: Db, at: Pick<AirtableClient, 'get'>, listRec: string, o: { target?: number; listOnly?: boolean; tuneSamples?: number } = {}): Promise<ExpandMoreInfo> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(listRec)) throw new Error(`"${listRec}" is not a Lead Lists record ID`);
  const rec = await at.get(LEAD_LISTS, listRec, [F.name, F.engineAction, F.engineStatus, F.sampleApproved, F.expansionTarget, F.sourceCount, F.companyGood, F.contactGood, F.leads, F.tamCheck]);
  if (!rec) throw new Error(`Lead List ${listRec} was not found`);
  const f = rec.fields;
  const last = (await db.query(`SELECT result FROM jobs WHERE kind='leadlist.expand' AND record_id=$1 AND status='succeeded' AND NOT dry_run ORDER BY id DESC LIMIT 1`, [listRec])).rows[0]?.result ?? null;
  const companies = num(last?.list?.total) || num(f[F.sourceCount]);
  const usable = num(f[F.companyGood]) || num(last?.list?.usable);
  const now = { companies, usable, tier1: last?.list?.tier1 !== undefined ? num(last.list.tier1) : null, contacts: num(f[F.contactGood]), leads: num(f[F.leads]) };
  const matching = num(last?.filterSearch?.matching) || tamOf(f[F.tamCheck]);
  const p = (await db.query(`SELECT id, state, ladder FROM campaign_plans WHERE lead_list_rec=$1 ORDER BY id DESC LIMIT 1`, [listRec])).rows[0] as { id: number; state: string; ladder: LadderState | null } | undefined;

  let blocked: string | null = null;
  const running = (await db.query(`SELECT id, kind FROM jobs WHERE record_id=$1 AND kind LIKE 'leadlist.%' AND status IN ('queued','running','retrying','waiting') ORDER BY id LIMIT 1`, [listRec])).rows[0];
  if (String(f[F.engineAction] ?? '')) blocked = `an Engine Action is already pressed (${String(f[F.engineAction])}); wait for it`;
  else if (running) blocked = `job ${running.id} (${running.kind}) is still running on this list; wait for it`;
  else if (f[F.sampleApproved] !== true) blocked = 'the company sample is not approved (Company Sample Approved)';
  let rewind = false;
  if (p && !blocked) {
    if (REWIND_STATES.includes(p.state)) rewind = !o.listOnly;
    // A list-only plan that is done (2026-12-02): the list grows on its own; the plan stays done.
    else if (p.state === 'list_ready') rewind = false;
    else if (LIST_RUNNING.includes(p.state)) blocked = `campaign plan ${p.id} is still in its list steps ("${p.state}"); it grows the list by itself`;
    else if (!o.listOnly) blocked = `campaign plan ${p.id} is "${p.state}" (past approval 2 / with the client): not moved. Use --list-only to press Expand on the list alone`;
  }

  // The target: given, else the plan's ladder (yield math, the TAM caps it), else none.
  let target = Math.round(Number(o.target) || 0); let targetWhy = target ? 'given' : '';
  if (!target && p?.ladder) {
    const lad: LadderState = { ...p.ladder, tam: matching ?? p.ladder.tam, approvedTo: Number.MAX_SAFE_INTEGER, ended: undefined };
    const step = nextRung(lad, { target: Math.max(p.ladder.target, usable), usable, leads: now.leads, exhausted: false });
    if (step.action === 'done') blocked ??= `the plan's goal is already reached (${step.note}); give a target to grow anyway`;
    else { target = step.to; targetWhy = `the plan's ladder: ${step.note}`; }
  }
  if (!target && !blocked) blocked = 'give a target (usable companies), e.g. leadlist-expand-more <rec> 9400';
  if (target && target <= usable && !blocked) blocked = `the list already has ${n(usable)} usable companies (target ${n(target)})`;
  const cost = expandCost({ target, usable, companies, contacts: now.contacts, leads: now.leads, matching, tuneSamples: o.tuneSamples });
  return { listRec, name: String(f[F.name] ?? listRec), target, targetWhy, now, matching, lastStop: last?.stoppedBecause ?? null, lastMessage: String(last?.message ?? ''), plan: p ? { id: p.id, state: p.state, rewind } : null, blocked, cost };
}

/** Plain lines for the CLI. Pure. */
export function expandMoreText(i: ExpandMoreInfo): string[] {
  const c = i.cost;
  return [
    `${i.name} (${i.listRec}): ${n(i.now.usable)} usable of ${n(i.now.companies)} companies${i.now.tier1 !== null ? ` (Tier 1 ${n(i.now.tier1)})` : ''}, ${n(i.now.leads)} verified leads.`,
    `Last expand: ${i.lastStop ?? 'none'}${i.matching ? `; ~${n(i.matching)} companies match the filters (free count)` : ''}.`,
    i.target ? `Target: ${n(i.target)} usable companies (${i.targetWhy}).` : 'Target: none yet.',
    `Cost (DiscoLike, Company plan): ~${n(c.newCompanies)} new company records ≈ $${c.companiesUsd.toFixed(2)} ($${USD_PER_1000_COMPANIES} per 1,000)`
      + (c.newContacts !== null ? `; ~${n(c.newContacts)} contacts with a checked email ≈ $${c.contactsUsd!.toFixed(2)} ($${USD_PER_1000_CONTACTS} per 1,000, Contacts Run)` : '; contacts: UNKNOWN until the first contacts run')
      + (c.tuneSamples ? `; filter tune: up to ${n(c.tuneSamples)} sample records ≈ $${((c.tuneSamples * USD_PER_1000_COMPANIES) / 1000).toFixed(2)}` : '')
      + '. MillionVerifier: 1 credit per new email. Companies and emails already in the list are never paid again.',
    c.expectedLeads !== null ? `Expected: ~${n(c.expectedLeads)} more verified leads at this list's measured yield.` : '',
    i.plan ? `Campaign plan ${i.plan.id} ("${i.plan.state}"): ${i.plan.rewind ? 'goes back to "expand"; the pipeline then finds contacts and verifies only the new companies by itself' : 'not moved'}.` : 'No campaign plan: after Expand, press Find Contacts and then Verify and Finalize on the list (only new companies and new emails are searched and paid for).',
    i.blocked ? `Not pressed: ${i.blocked}.` : '',
  ].filter(Boolean);
}

/** Press Expand Companies the normal way (Engine Action) and re-open the plan's ladder. Returns what it did. */
export async function pressExpandMore(db: Db, at: Pick<AirtableClient, 'update'>, i: ExpandMoreInfo): Promise<string> {
  if (i.blocked) throw new Error(`not pressed: ${i.blocked}`);
  await at.update(LEAD_LISTS, i.listRec, { [F.expansionTarget]: i.target, [F.engineAction]: 'Expand Companies' });
  let planNote = '';
  if (i.plan?.rewind) {
    const p = (await db.query(`SELECT ladder FROM campaign_plans WHERE id=$1`, [i.plan.id])).rows[0];
    const lad = (p?.ladder ?? null) as LadderState | null;
    if (lad) {
      const rungs = lad.rungs?.length ? lad.rungs : [{ companies: lad.target, usable: i.now.usable, leads: i.now.leads, yield: i.now.usable ? Math.round((i.now.leads / i.now.usable) * 1000) / 1000 : null, at: new Date().toISOString() }];
      const next: LadderState = { ...lad, rungs, target: i.target, approvedTo: Math.max(lad.approvedTo ?? 0, i.target), ended: undefined, asked: undefined, flag: undefined,
        note: `Continued by hand (leadlist-expand-more): expand to ${n(i.target)} companies; only new companies are searched` };
      await db.query(`UPDATE campaign_plans SET state='expand', ladder=$2, plan_error=NULL, updated_at=now() WHERE id=$1`, [i.plan.id, JSON.stringify(next)]);
    } else await db.query(`UPDATE campaign_plans SET state='expand', plan_error=NULL, updated_at=now() WHERE id=$1`, [i.plan.id]);
    planNote = ` Campaign plan ${i.plan.id}: back at "expand" (was "${i.plan.state}"); contacts and verify for the new companies follow by themselves.`;
  }
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: `Expand companies to ${n(i.target)}: ${i.name}`,
    detail: `leadlist-expand-more: the list had ${n(i.now.usable)} usable companies. Pressed Expand Companies (target ${n(i.target)}); lookalikes are used up, so the filter search adds the volume. Only new companies are searched and paid for.`, jobKind: null, key: `expand-more:${i.listRec}:${i.target}:${Date.now()}` });
  return `Pressed Expand Companies on ${i.name} (target ${n(i.target)}); the bridge starts it within about 30 seconds.${planNote}`;
}
