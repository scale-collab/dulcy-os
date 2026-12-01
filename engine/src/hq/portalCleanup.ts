// portal-leads-cleanup (2026-11-30, Alex's live review of the client portal): the Emails rows a client's Leads pipeline
// should not show, found with the portal's own rules:
//   • wrong client  the row's own links say this client, but its campaign ("[Workspace] …") is another client's
//                   (Joseph LaPointe: a Twenty West Media (Internal) reply written as Human Marketing's);
//   • duplicate     the same lead (email) twice; the row with the newest reply is kept (two "Anne Brown" rows);
//   • own person    the client's own people (Portal Users, Billing Email, its domains): listed only, never changed
//                   (the portal already leaves them out).
// Without --apply nothing is written. With --apply it never deletes: the Emails table has no hide checkbox, so the
// one duplicate-style field it has, "Duplicate Cleanup Archive", gets a "PORTAL-HIDDEN …" line (the portal's Emails
// read skips such rows). A row whose archive already holds merged data (JSON from the old duplicate cleanup) is not
// touched (listed as skipped), so that data is never altered. Alex runs it.
import type { AirtableRecord } from '../providers/airtable.js';
import { EMAILS, EF, RA, val } from '../agents/emailsFields.js';
import type { HqAirtable } from './decisions.js';
import {
  cachedWs, campaignOwnerName, clientSource, dedupeLeads, emailOwnerMarks, trueOwner, groupName, isOwnEmail, owners, PORTAL_HIDDEN, slice, visibleLead,
} from './portal.js';
import { groupWorkspaces } from './clients.js';
import { EX } from './portalFields.js';

export interface CleanupRow { client: string; id: string; kind: 'wrong-client' | 'relink' | 'duplicate' | 'own-person'; lead: string; why: string; keep?: string; /** relink: the right client's Workspace IDs record */ to?: string }
const isActive = (g: AirtableRecord[]) => g.some((w) => val(w.fields.Status) === 'Active');
const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/** What the cleanup would change for one client group. Pure (given the client's source). */
export function cleanupRowsFor(src: Parameters<typeof slice>[0], clientRec: string): CleanupRow[] {
  const mine = slice(src, clientRec);
  if (!mine) return [];
  const o = owners(src.ws);
  const me = o.groups.findIndex((g) => g.some((w) => w.id === clientRec));
  const client = groupName(mine.group);
  const out: CleanupRow[] = [];
  const lead = (r: AirtableRecord) => `${val(r.fields[EF.leadName]) || 'Unknown name'}${val(r.fields[EF.company]) ? ` (${val(r.fields[EF.company])})` : ''}`;
  for (const r of src.emails) {
    const marks = emailOwnerMarks(r.fields, o);
    if (!marks.includes(me) || marks.every((m) => m === me)) continue;
    // Its workspace ID decides (2026-12-01): a stale Clients Table link is fixed, not hidden. Listed once (by its owner).
    const owner = trueOwner(r.fields, o);
    if (owner !== null) {
      if (owner !== me) continue;
      const bisonId = val(r.fields[EF.workspace]);
      const main = o.groups[owner].find((w) => val(w.fields.ID) === bisonId) ?? o.groups[owner][0];
      out.push({ client, id: r.id, kind: 'relink', lead: lead(r), why: `its workspace ID ${bisonId} is ${client}'s; the Clients Table link is fixed to ${client}`, to: main.id });
      continue;
    }
    const camp = campaignOwnerName(val(r.fields[EF.campaign]));
    const campOther = !!camp && o.byName.has(camp.toLowerCase()) && o.byName.get(camp.toLowerCase()) !== me;
    out.push({ client, id: r.id, kind: 'wrong-client', lead: lead(r), why: campOther ? `its links say ${client}, its campaign is ${camp}'s` : `it is linked to ${client} and to another client` });
  }
  const d = dedupeLeads(mine.emails.filter((e) => visibleLead(e.fields)));
  const byId = new Map(mine.emails.map((e) => [e.id, e]));
  for (const [keep, ids] of d.ids) for (const id of ids) if (id !== keep) out.push({ client, id, kind: 'duplicate', lead: lead(byId.get(id)!), why: `same lead as ${keep} (lead id, email or name + company; newest reply, kept)`, keep });
  for (const r of src.emails) {
    if (!marks1(r)) continue;
    const em = val(r.fields[EF.leadEmail]).trim().toLowerCase();
    if (isOwnEmail(em, mine.own) || (mine.own.inboxes?.has(em) && !val(r.fields[EF.leadName]).trim() && !val(r.fields[EF.company]).trim())) out.push({ client, id: r.id, kind: 'own-person', lead: lead(r), why: `${client}'s own person or domain (the portal leaves it out; not changed)` });
  }
  return out;
  function marks1(r: AirtableRecord) { return trueOwner(r.fields, o) === me; }
}

/** Every active client (or the one named), its rows to clean, and with apply the PORTAL-HIDDEN marks written. */
/**
 * Undo (2026-11-30 night): take every PORTAL-HIDDEN line this command wrote off the Emails rows, so the fixed rules can
 * decide again (the first run keyed duplicates on our own sending inbox and hid real leads). Returns the rows cleared.
 */
export async function portalLeadsUnhide(at: HqAirtable): Promise<string[]> {
  const rows = await at.list(EMAILS, `FIND('${PORTAL_HIDDEN}',{Duplicate Cleanup Archive}&'')`, [EX.archive], 10000);
  const out: string[] = [];
  for (const r of rows) {
    const old = String(r.fields[EX.archive] ?? '');
    const next = old.split('\n').filter((l) => !l.includes(PORTAL_HIDDEN)).join('\n').trim();
    await at.update(EMAILS, r.id, { [EX.archive]: next });
    out.push(r.id);
  }
  return out;
}
export async function portalLeadsCleanup(at: HqAirtable, opts: { client?: string; apply?: boolean; now?: Date } = {}) {
  const ws = await cachedWs(at);
  const want = (opts.client ?? '').trim().toLowerCase();
  const groups = groupWorkspaces(ws).filter(isActive).filter((g) => !want || groupName(g).toLowerCase() === want || g.some((w) => val(w.fields.Name).toLowerCase() === want || w.id === opts.client));
  if (want && !groups.length) throw new Error(`no active client named "${opts.client}"`);
  const rows: CleanupRow[] = [];
  for (const g of groups) {
    const src = await clientSource(at, g[0].id, ['emails', 'portalUsers']);
    if (src) rows.push(...cleanupRowsFor(src, g[0].id));
  }
  const marked: string[] = []; const skipped: string[] = [];
  if (opts.apply) {
    const day = nyDay(opts.now ?? new Date());
    for (const r of rows.filter((x) => x.kind !== 'own-person')) {
      if (marked.includes(r.id)) continue;
      // A stale Clients Table link: point it at the client its workspace ID names (no hide mark).
      if (r.kind === 'relink' && r.to) { await at.update(EMAILS, r.id, { [RA.clients]: [r.to] }); marked.push(r.id); continue; }
      const cur = await at.get(EMAILS, r.id, [EX.archive]);
      const old = String(cur?.fields[EX.archive] ?? '').trim();
      if (old.includes(PORTAL_HIDDEN)) { marked.push(r.id); continue; }
      if (/^[{[]/.test(old)) { skipped.push(r.id); continue; }
      const line = `${PORTAL_HIDDEN} ${day} (portal-leads-cleanup): ${r.kind === 'duplicate' ? `duplicate of ${r.keep}` : `wrong client: ${r.why}`}.`;
      await at.update(EMAILS, r.id, { [EX.archive]: [old, line].filter(Boolean).join('\n') });
      marked.push(r.id);
    }
  }
  return { rows, marked, skipped };
}

/** The CLI's lines. Pure. */
export function cleanupText(r: Awaited<ReturnType<typeof portalLeadsCleanup>>, apply: boolean): string[] {
  const lines: string[] = [];
  const label = { 'wrong-client': 'Wrong client (hidden)', relink: 'Wrong Clients Table link (fixed)', duplicate: 'Duplicate', 'own-person': "Client's own person" } as const;
  for (const kind of ['relink', 'wrong-client', 'duplicate', 'own-person'] as const) {
    const list = r.rows.filter((x) => x.kind === kind);
    lines.push(`${label[kind]}: ${list.length}`);
    for (const x of list) lines.push(`  ${x.client} · ${x.id} · ${x.lead} → ${x.why}${r.skipped.includes(x.id) ? ' [skipped: its archive holds merged data]' : ''}`);
  }
  const fix = r.rows.filter((x) => x.kind !== 'own-person').length;
  lines.push(apply ? `Fixed or marked ${r.marked.length} row${r.marked.length === 1 ? '' : 's'} (links fixed; others PORTAL-HIDDEN in Duplicate Cleanup Archive); ${r.skipped.length} skipped. Nothing deleted.`
    : `Would fix ${r.rows.filter((x) => x.kind === 'relink').length} links and hide ${fix - r.rows.filter((x) => x.kind === 'relink').length} rows. Nothing was changed. Run again with --apply.`);
  return lines;
}
