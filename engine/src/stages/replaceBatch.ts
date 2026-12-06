// ONE card for every domain replacement waiting (Alex 2026-12-06: 113 "Replace <domain>?" cards, one per inbox and
// twice per domain, buried his copy approvals; "what if I want to replace a certain amount, like 25"). Ledger asks the
// money yes/no (Money pile); Atlas found the failed retests. Worst score first; Request changes with a number ("25")
// narrows the card to the 25 worst; ✅ ticks Approve Purchase on one queue record per domain, nothing more.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { trackClose } from '../hq/agentTasks.js';
import { QUEUE, SQ, ACCOUNTS, EA, restTaskKey, cancelledDomains } from './accountHealth.js';
import type { Config } from '../config.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { LIVE_STATUSES } from './campaignControl.js';
import { WS_T, WSF } from '../agents/ppcBilling.js';

export const DOMAIN_PRICE = 9.99;
export interface ReplaceItem { queueId: string; accountId: string; domain: string; email: string; score: number; created: string; workspaceId?: number; workspace?: string; notSending?: boolean }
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
  for (const i of [...items].sort((a, b) => Number(!!a.notSending) - Number(!!b.notSending) || a.score - b.score || a.created.localeCompare(b.created))) if (!byDom.has(i.domain)) byDom.set(i.domain, i);
  const doms = [...byDom.values()];
  if (!doms.length) return null;
  const take = Math.max(1, Math.min(count && count > 0 ? count : doms.length, doms.length));
  const all = take === doms.length;
  // Each line names the client workspace (Alex 2026-12-06: "I have to know when to replace client domains").
  // A workspace with no campaign sending is marked, not hidden: Alex decides (2026-12-06: "the correct thing is the decision card to approve or reject").
  const lines = doms.slice(0, 80).map((d, i) => `${i < take ? '✓' : '·'} ${d.domain}: ${d.score}%${d.workspace ? ` (${d.workspace}${d.notSending ? ', not sending now' : ''})` : d.workspaceId ? ` (workspace ${d.workspaceId}${d.notSending ? ', not sending now' : ''})` : ''}`);
  const idle = doms.filter((d) => d.notSending).length;
  return {
    title: `Replace ${all ? '' : `${take} of `}${plural(doms.length, 'domain')}? (${plural(items.length, 'inbox')} failed the spam retest)`.replace('inboxs', 'inboxes'),
    issue: `${plural(items.length, 'inbox')} on ${plural(doms.length, 'domain')} failed the 7-day spam retest (under 60% in the inbox). Worst first; ✓ = covered by ✅:\n${lines.join('\n')}${doms.length > 80 ? `\n…and ${doms.length - 80} more` : ''}`,
    checked: 'Each inbox rested 7 days at 0/day, then failed the retest. They stay at 0/day until replaced, so nothing bad is sending.',
    fix: `✅ = replace the ${all ? '' : `${take} `}worst: ${take} new .com domains × ${usd(DOMAIN_PRICE)} = ${usd(take * DOMAIN_PRICE)}, plus ${take * 2} Google inboxes (Cheap Inboxes). The card is charged only after the final approval in Buy Domains & Inboxes.\nFewer? Request changes with a number, e.g. "25": only the 25 worst.${all ? '' : ` The other ${doms.length - take} come back on a new card.`}${idle ? `\n${plural(idle, 'domain')} ${idle === 1 ? 'is' : 'are'} in a workspace not sending now: ❌ (or a number that leaves ${idle === 1 ? 'it' : 'them'} out) keeps ${idle === 1 ? 'it' : 'them'} resting and retested weekly.` : ''}\n❌ = buy nothing now; they stay at 0/day.`,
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
export async function syncReplaceCard(at: AirtableClient, db: Db | null, opts: { count?: number; dryRun?: boolean; cfg?: SendCfg; sending?: (ws: number[]) => Promise<Set<number>> } = {}): Promise<{ decision: string; domains: number; take: number; merged: number; notOwned: number; held: { domain: string; workspace: string }[] }> {
  const recent = `IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-90,'days'))`;
  const q = await at.list(QUEUE, recent, Object.values(SQ), 1000);
  const replace = q.filter((r) => v(r.fields[SQ.action]) === 'Replace Domain');
  const domainOf = (r: (typeof q)[number]) => (v(r.fields[SQ.name]).replace(/^Replace Domain — /, '').split('@')[1] ?? '').toLowerCase();
  const done = new Set(replace.filter((r) => r.fields[SQ.approve] || v(r.fields[SQ.status]) !== 'Pending Review').map(domainOf));
  // Never offer to re-buy a domain Alex already cancelled (Alex 2026-12-06).
  const cancelled = await cancelledDomains(at);
  const pending = replace.filter((r) => !r.fields[SQ.approve] && v(r.fields[SQ.status]) === 'Pending Review' && !done.has(domainOf(r)) && domainOf(r));
  const notOwned = new Set(pending.filter((r) => cancelled.has(domainOf(r))).map(domainOf)).size;
  const owned: ReplaceItem[] = pending.filter((r) => !cancelled.has(domainOf(r)))
    .map((r) => ({ queueId: r.id, accountId: links(r.fields[SQ.account])[0] ?? '', domain: domainOf(r), email: v(r.fields[SQ.name]).replace(/^Replace Domain — /, ''), score: Number(v(r.fields[SQ.score])) || 0, created: v(r.fields[SQ.createdAt]) || r.createdTime || '' }));
  await addWorkspaces(at, owned);
  // Which workspaces are sending: a domain in one that is not is marked "not sending now" on the card (Alex 2026-12-06).
  const sending = opts.sending ?? (opts.cfg ? (ws: number[]) => sendingWorkspaces(opts.cfg!, ws) : null);
  const live = sending ? await sending([...new Set(owned.map((i) => i.workspaceId ?? 0).filter((w) => w > 0))]) : null;
  for (const i of owned) i.notSending = !!live && !!i.workspaceId && !live.has(i.workspaceId);
  // Not-sending ones stay on the card, marked, and go last (Alex decides; nothing is held back automatically).
  const items = [...owned.filter((i) => !i.notSending), ...owned.filter((i) => i.notSending)];
  const held = [...new Map(owned.filter((i) => i.notSending).map((i) => [i.domain, { domain: i.domain, workspace: i.workspace || `workspace ${i.workspaceId}` }])).values()];
  const open = await at.list(DECISIONS, `AND(OR({Status}='Waiting',{Status}='New'),{Action}='Approve Purchase')`, [DF.title, DF.actionInput, DF.status], 500);
  const perInbox = open.filter((d) => /"queueRecordId"/.test(v(d.fields[DF.actionInput])) && /^Replace /.test(v(d.fields[DF.title])));
  const batch = open.find((d) => batchInput(d.fields[DF.actionInput]));
  const prev = batch ? batchInput(batch.fields[DF.actionInput]) : null;
  const card = replaceBatch(items, opts.count ?? (prev && prev.count < prev.queueRecordIds.length ? prev.count : undefined));
  if (opts.dryRun) return { decision: batch?.id ?? '', domains: card?.domains ?? 0, take: card?.take ?? 0, merged: perInbox.length, notOwned, held };
  let decision = batch?.id ?? '';
  if (!card) {
    const why = notOwned ? `${notOwned} domain${notOwned === 1 ? ' is' : 's are'} already cancelled` : '';
    if (batch) await at.update(DECISIONS, batch.id, { [DF.status]: 'Done', [DF.result]: why ? `Nothing to buy: ${why}.` : 'Nothing left to replace.' });
  } else {
    const fields = { [DF.title]: card.title, [DF.issue]: card.issue, [DF.checked]: card.checked, [DF.fix]: card.fix, [DF.details]: card.details, [DF.actionInput]: JSON.stringify(card.input) };
    if (batch) await at.update(DECISIONS, batch.id, fields);
    else decision = await at.create(DECISIONS, { ...fields, [DF.agent]: 'Ledger', [DF.status]: 'New', [DF.action]: 'Approve Purchase' });
  }
  for (const d of perInbox) await at.update(DECISIONS, d.id, { [DF.status]: 'Done', [DF.result]: card ? `Merged into one card: ${card.title}` : 'Closed: nothing to buy (domain already cancelled or handled).' });
  if (db) for (const i of items) if (i.accountId) await trackClose(db, restTaskKey(i.accountId), 'On the one "Replace domains" card in Money');
  return { decision, domains: card?.domains ?? 0, take: card?.take ?? 0, merged: perInbox.length, notOwned, held };
}

type SendCfg = Pick<Config, 'emailBisonKeys' | 'emailBisonBaseUrl' | 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>;

/** Each item's EmailBison workspace (from its Email Accounts record) and the workspace's client name. */
async function addWorkspaces(at: Pick<AirtableClient, 'list'>, items: ReplaceItem[]): Promise<void> {
  const ids = [...new Set(items.map((i) => i.accountId).filter(Boolean))];
  const ws = new Map<string, number>();
  try {
    for (let k = 0; k < ids.length; k += 40) {
      const chunk = ids.slice(k, k + 40);
      for (const r of await at.list(ACCOUNTS, `OR(${chunk.map((id) => `RECORD_ID()='${id}'`).join(',')})`, [EA.workspaceId], 100)) ws.set(r.id, Number(v(r.fields[EA.workspaceId])) || 0);
    }
    const names = new Map((await at.list(WS_T, `{ID}>0`, [WSF.name, WSF.wsId], 1000)).map((r) => [Number(v(r.fields[WSF.wsId])) || -1, v(r.fields[WSF.name])] as [number, string]));
    for (const i of items) { i.workspaceId = ws.get(i.accountId) || undefined; i.workspace = (i.workspaceId && names.get(i.workspaceId)) || undefined; }
  } catch { /* the card still works without workspace names */ }
}

/** Workspaces with a campaign queued, launching or active. A workspace that cannot be read counts as sending (it stays on the card). */
export async function sendingWorkspaces(cfg: SendCfg, workspaceIds: number[]): Promise<Set<number>> {
  const out = new Set<number>();
  for (const ws of workspaceIds) {
    try {
      const list = await bisonForTeam(cfg, '', ws).listCampaigns();
      if (list.some((c) => LIVE_STATUSES.includes(String(c.status ?? '').toLowerCase()))) out.add(ws);
    } catch { out.add(ws); }
  }
  return out;
}
