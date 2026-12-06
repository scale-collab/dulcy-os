// ONE card for every domain replacement waiting (Alex 2026-12-06: 113 "Replace <domain>?" cards, one per inbox and
// twice per domain, buried his copy approvals; "what if I want to replace a certain amount, like 25"). Ledger asks the
// money yes/no (Money pile); Atlas found the failed retests. Worst score first; Request changes with a number ("25")
// narrows the card to the 25 worst; ✅ ticks Approve Purchase on one queue record per domain, nothing more.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { trackClose } from '../hq/agentTasks.js';
import { QUEUE, SQ, restTaskKey, cancelledDomains } from './accountHealth.js';

export const DOMAIN_PRICE = 9.99;
export interface ReplaceItem { queueId: string; accountId: string; domain: string; email: string; score: number; created: string }
export interface BatchCard { title: string; issue: string; checked: string; fix: string; details: string; input: { queueRecordIds: string[]; count: number }; domains: number; inboxes: number; take: number }

const v = (x: unknown): string => (Array.isArray(x) ? v(x[0]) : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? (x as any).id ?? '') : String(x)).trim();
const links = (x: unknown): string[] => (Array.isArray(x) ? x.map((y) => (typeof y === 'string' ? y : (y as any)?.id)).filter(Boolean) : []);
const usd = (x: number) => `$${x.toFixed(2).replace(/\.00$/, '')}`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** A number Alex wrote on the card ("25", "replace 25", "just the worst 25"). 0 = none. Pure. */
export function countFromNotes(text: string): number {
  const m = /\b(\d{1,4})\b/.exec(String(text ?? ''));
  return m ? Number(m[1]) : 0;
}

/** The one card: one line per domain, worst score first (then oldest), the first `count` covered by ✅. Pure. */
export function replaceBatch(items: ReplaceItem[], count?: number): BatchCard | null {
  const byDom = new Map<string, ReplaceItem>();
  for (const i of [...items].sort((a, b) => a.score - b.score || a.created.localeCompare(b.created))) if (!byDom.has(i.domain)) byDom.set(i.domain, i);
  const doms = [...byDom.values()];
  if (!doms.length) return null;
  const take = Math.max(1, Math.min(count && count > 0 ? count : doms.length, doms.length));
  const all = take === doms.length;
  const lines = doms.slice(0, 80).map((d, i) => `${i < take ? '✓' : '·'} ${d.domain}: ${d.score}%`);
  return {
    title: `Replace ${all ? '' : `${take} of `}${plural(doms.length, 'domain')}? (${plural(items.length, 'inbox')} failed the spam retest)`.replace('inboxs', 'inboxes'),
    issue: `${plural(items.length, 'inbox')} on ${plural(doms.length, 'domain')} failed the 7-day spam retest (under 60% in the inbox). Worst first; ✓ = covered by ✅:\n${lines.join('\n')}${doms.length > 80 ? `\n…and ${doms.length - 80} more` : ''}`,
    checked: 'Each inbox rested 7 days at 0/day, then failed the retest. They stay at 0/day until replaced, so nothing bad is sending.',
    fix: `✅ = replace the ${all ? '' : `${take} `}worst: ${take} new .com domains × ${usd(DOMAIN_PRICE)} = ${usd(take * DOMAIN_PRICE)}, plus ${take * 2} Google inboxes (Cheap Inboxes). The card is charged only after the final approval in Buy Domains & Inboxes.\nFewer? Request changes with a number, e.g. "25": only the 25 worst.${all ? '' : ` The other ${doms.length - take} come back on a new card.`}\n❌ = buy nothing now; they stay at 0/day.`,
    details: `Spam Remediation Queue records, one per domain, worst first: ${doms.map((d) => d.queueId).join(' ')}`,
    input: { queueRecordIds: doms.map((d) => d.queueId), count: take }, domains: doms.length, inboxes: items.length, take,
  };
}

/** The open batch card's Action Input, or null (a per-inbox card has queueRecordId instead). Pure. */
export function batchInput(raw: unknown): { queueRecordIds: string[]; count: number } | null {
  try { const j = JSON.parse(String(raw ?? '{}')); return Array.isArray(j.queueRecordIds) ? { queueRecordIds: j.queueRecordIds.map(String), count: Number(j.count) || j.queueRecordIds.length } : null; } catch { return null; }
}

/**
 * Bring the one card up to date: every replacement still waiting (one per domain; a domain already approved is left
 * out), the old one-per-inbox cards closed as merged, their per-inbox HQ tasks closed. `count` = Alex's number.
 */
export async function syncReplaceCard(at: AirtableClient, db: Db | null, opts: { count?: number; dryRun?: boolean } = {}): Promise<{ decision: string; domains: number; take: number; merged: number; notOwned: number }> {
  const recent = `IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-90,'days'))`;
  const q = await at.list(QUEUE, recent, Object.values(SQ), 1000);
  const replace = q.filter((r) => v(r.fields[SQ.action]) === 'Replace Domain');
  const domainOf = (r: (typeof q)[number]) => (v(r.fields[SQ.name]).replace(/^Replace Domain — /, '').split('@')[1] ?? '').toLowerCase();
  const done = new Set(replace.filter((r) => r.fields[SQ.approve] || v(r.fields[SQ.status]) !== 'Pending Review').map(domainOf));
  // Never offer to re-buy a domain Alex already cancelled (Alex 2026-12-06).
  const cancelled = await cancelledDomains(at);
  const pending = replace.filter((r) => !r.fields[SQ.approve] && v(r.fields[SQ.status]) === 'Pending Review' && !done.has(domainOf(r)) && domainOf(r));
  const notOwned = new Set(pending.filter((r) => cancelled.has(domainOf(r))).map(domainOf)).size;
  const items: ReplaceItem[] = pending.filter((r) => !cancelled.has(domainOf(r)))
    .map((r) => ({ queueId: r.id, accountId: links(r.fields[SQ.account])[0] ?? '', domain: domainOf(r), email: v(r.fields[SQ.name]).replace(/^Replace Domain — /, ''), score: Number(v(r.fields[SQ.score])) || 0, created: v(r.fields[SQ.createdAt]) || r.createdTime || '' }));
  const open = await at.list(DECISIONS, `AND(OR({Status}='Waiting',{Status}='New'),{Action}='Approve Purchase')`, [DF.title, DF.actionInput, DF.status], 500);
  const perInbox = open.filter((d) => /"queueRecordId"/.test(v(d.fields[DF.actionInput])) && /^Replace /.test(v(d.fields[DF.title])));
  const batch = open.find((d) => batchInput(d.fields[DF.actionInput]));
  const prev = batch ? batchInput(batch.fields[DF.actionInput]) : null;
  const card = replaceBatch(items, opts.count ?? (prev && prev.count < prev.queueRecordIds.length ? prev.count : undefined));
  if (opts.dryRun) return { decision: batch?.id ?? '', domains: card?.domains ?? 0, take: card?.take ?? 0, merged: perInbox.length, notOwned };
  let decision = batch?.id ?? '';
  if (!card) {
    if (batch) await at.update(DECISIONS, batch.id, { [DF.status]: 'Done', [DF.result]: notOwned ? `Nothing to buy: ${notOwned} domain${notOwned === 1 ? ' is' : 's are'} already cancelled.` : 'Nothing left to replace.' });
  } else {
    const fields = { [DF.title]: card.title, [DF.issue]: card.issue, [DF.checked]: card.checked, [DF.fix]: card.fix, [DF.details]: card.details, [DF.actionInput]: JSON.stringify(card.input) };
    if (batch) await at.update(DECISIONS, batch.id, fields);
    else decision = await at.create(DECISIONS, { ...fields, [DF.agent]: 'Ledger', [DF.status]: 'New', [DF.action]: 'Approve Purchase' });
  }
  for (const d of perInbox) await at.update(DECISIONS, d.id, { [DF.status]: 'Done', [DF.result]: card ? `Merged into one card: ${card.title}` : 'Closed: nothing to buy (domain already cancelled or handled).' });
  if (db) for (const i of items) if (i.accountId) await trackClose(db, restTaskKey(i.accountId), 'On the one "Replace domains" card in Money');
  return { decision, domains: card?.domains ?? 0, take: card?.take ?? 0, merged: perInbox.length, notOwned };
}
