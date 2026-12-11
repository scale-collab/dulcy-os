// leadlist.import_source (Alex, 2026-12-11): a campaign plan whose list comes from somewhere other than DiscoLike.
// Source 'past_replies' = leads already in the client's EmailBison workspace(s), read from the Airtable Emails table
// (synced from EmailBison). The rows go through the same exclusions every list has (do not contact, unsubscribed,
// bounced, the client's Do Not Contact domains, booked / closed, the client handling it, people already in another
// list of this client in progress, a reply newer than the quiet days), then into the same places a DiscoLike list
// uses: lead_companies / lead_contacts (Tier 1, source past_replies) and the engine sheet (companies tab + Contacts
// tab, the columns Verify and Finalize reads). After that the list runs the usual way: approval 1, Verify and
// Finalize (MillionVerifier), copy, QA, approval 2, build, launch checks.
// Never falls back to DiscoLike. Read-only on Airtable's Emails table; writes the Lead List's count fields (not its
// Engine Status). A dry run reads and counts, and writes nothing.
import type { Stage } from './index.js';
import type { JobContext } from '../context.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createSheetsClient } from '../providers/google.js';
import { F, LEAD_LISTS, doNotContactDomains } from '../airtable/bridge.js';
import { EMAILS, EF, BK, RA, val } from '../agents/emailsFields.js';
import { IN_PROGRESS } from '../campaign/siblings.js';
import { ensureCompanySheet, mirrorCompanies, saveCompanies } from '../leadlist/store.js';
import { ensureContactTabs, rewriteContactTabs, saveContacts } from '../leadlist/contactStore.js';
import { excludedText, pickPastReplies, sameClient, toImported, LIST_SOURCE_LABEL, INTERESTED_STATUSES, DEFAULT_QUIET_DAYS, type PastReplyRow, type SourceOpts, type ListSource } from '../leadlist/listSource.js';

/** The Workspace IDs table (one row per EmailBison workspace; the plan's ws_rec is one of them). */
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const CLIENT_DNC = 'fld3WoTPy9lxhRgdz';
/** The most Emails rows read per import (a client's whole reply history is far smaller). */
export const IMPORT_MAX_ROWS = 20_000;
const EMAIL_FIELDS = [EF.leadEmail, EF.leadName, EF.company, EF.leadStatus, EF.stage, EF.latestReplyAt, EF.latestReply, EF.workspace, EF.dnc, EF.clientHandling, BK.opportunity, RA.intent];

/** The workspaces to read: the ones the brief named (each must be this client's), else the plan's own. */
async function resolveWorkspaces(at: AirtableClient, wsRec: string, client: string, named: number[]): Promise<{ ids: number[]; names: string[] }> {
  const own = (await at.list(WORKSPACES, `RECORD_ID()='${wsRec}'`, ['ID', 'Name'], 1, { byName: true }))[0];
  const ownId = Number(own?.fields.ID) || 0;
  const clientName = val(own?.fields.Name) || client;
  if (!named.length) {
    if (!ownId) throw new PermanentError(`the client's workspace record ${wsRec} has no EmailBison ID, so its past replies cannot be read`);
    return { ids: [ownId], names: [clientName] };
  }
  const rows = await at.list(WORKSPACES, `OR(${named.map((n) => `{ID}=${n}`).join(',')})`, ['ID', 'Name'], named.length * 3, { byName: true });
  const names: string[] = [];
  for (const n of named) {
    const w = rows.find((x) => Number(x.fields.ID) === n);
    if (!w) throw new PermanentError(`workspace ${n} (named in the brief) is not in the Workspace IDs table`);
    const name = val(w.fields.Name);
    if (n !== ownId && !sameClient(name, clientName) && !sameClient(name, client)) {
      throw new PermanentError(`workspace ${n} ("${name || 'no name'}") does not look like ${clientName}'s; nothing imported. Fix the workspace numbers in the brief (Request changes) or confirm it`);
    }
    names.push(name || `workspace ${n}`);
  }
  return { ids: named, names };
}

/** One Emails row as the source reads it. */
const toRow = (f: Record<string, unknown>): PastReplyRow => ({
  email: val(f[EF.leadEmail]), name: val(f[EF.leadName]), company: val(f[EF.company]), status: val(f[EF.leadStatus]), stage: val(f[EF.stage]),
  latestReplyAt: val(f[EF.latestReplyAt]), latestReply: val(f[EF.latestReply]).slice(0, 2000), workspace: val(f[EF.workspace]),
  dnc: f[EF.dnc] === true || /^(?:true|yes|1)$/i.test(val(f[EF.dnc])), clientHandling: f[EF.clientHandling] === true || /^(?:true|yes|1)$/i.test(val(f[EF.clientHandling])),
  opportunity: val(f[BK.opportunity]), intent: val(f[RA.intent]),
});

export const importSourceStage: Stage = async (ctx: JobContext) => {
  const cfg = ctx.cfg;
  const listRec = ctx.job.record_id;
  const planId = Number((ctx.job.input as { planId?: number }).planId);
  if (!/^rec[A-Za-z0-9]{14}$/.test(listRec)) throw new PermanentError(`"${listRec}" is not a Lead List record id`);
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const plan = (await ctx.db.query(`SELECT id, ws_rec, client, state, lead_list_rec, list_source, source_opts, plan->>'campaign_name' AS name FROM campaign_plans WHERE id=$1`, [planId])).rows[0];
  if (!plan) throw new PermanentError(`campaign plan ${planId} not found`);
  if (plan.lead_list_rec !== listRec) throw new PermanentError(`plan ${planId}'s list is now ${plan.lead_list_rec ?? 'none'}, not ${listRec}; nothing imported`);
  const source = String(plan.list_source ?? 'discolike') as ListSource;
  if (source !== 'past_replies') throw new PermanentError(`plan ${planId}'s list source is "${source}": nothing to import (DiscoLike lists are built by Generate Filters)`);
  const opts: SourceOpts = { statuses: INTERESTED_STATUSES, quiet_days: DEFAULT_QUIET_DAYS, workspaces: [], ...(plan.source_opts ?? {}) };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });

  // 1. Read (free): the workspaces, the client's Do Not Contact domains, the past reply rows, the emails in sibling lists.
  const ws = await ctx.step('workspaces', () => resolveWorkspaces(at, plan.ws_rec, plan.client, opts.workspaces ?? []));
  const dncDomains = doNotContactDomains((await at.get(WORKSPACES, plan.ws_rec, [CLIENT_DNC]))?.fields[CLIENT_DNC]);
  const formula = `OR(${ws.ids.map((n) => `{Workspace ID (Bison)}='${n}'`).join(',')})`;
  const records = await at.list(EMAILS, formula, EMAIL_FIELDS, IMPORT_MAX_ROWS);
  const others = new Set((await ctx.db.query(
    `SELECT DISTINCT lower(k.email) AS email FROM campaign_plans o JOIN lead_contacts k ON k.list_id = o.lead_list_rec AND k.tier <> 'Cut'
      WHERE o.ws_rec = $1 AND o.id <> $2 AND o.lead_list_rec IS NOT NULL AND o.lead_list_rec <> $3 AND (o.state = ANY($4) OR o.state = 'live')`,
    [plan.ws_rec, planId, listRec, IN_PROGRESS])).rows.map((r) => String(r.email)));
  const picked = pickPastReplies(records.map((r) => toRow(r.fields)), { ...opts, now: new Date(), dncDomains, otherPlans: others });
  const imported = picked.kept.map(toImported);
  const domains = new Set(imported.map((x) => x.company.domain));
  const excludedTotal = Object.values(picked.excluded).reduce((a, b) => a + b, 0);
  const sample = imported.slice(0, 5).map((x) => ({ name: x.contact.name, company: x.contact.company_name, email: x.contact.email, signal: x.fit.signals[0] }));
  const filtersText = `${opts.statuses?.length ? `reply type ${opts.statuses.join(', ')}` : 'any reply type'}; every pipeline stage except booked / closed; quiet ${opts.quiet_days ?? DEFAULT_QUIET_DAYS}+ days${opts.include_free ? '; free-mail kept' : ''}`;
  const base = {
    source: 'past_replies', sourceLabel: LIST_SOURCE_LABEL.past_replies, workspaces: ws.ids, workspaceNames: ws.names, statuses: opts.statuses ?? [], quietDays: opts.quiet_days ?? DEFAULT_QUIET_DAYS,
    filters: filtersText, found: picked.found, excluded: picked.excluded, excludedTotal, imported: imported.length, companies: domains.size, sample,
    truncated: records.length >= IMPORT_MAX_ROWS,
  };
  const counts = `${picked.found.toLocaleString('en-US')} found → ${excludedTotal.toLocaleString('en-US')} excluded → ${imported.length.toLocaleString('en-US')} imported (${domains.size.toLocaleString('en-US')} companies)`;
  if (ctx.dryRun) return { dryRun: true, ...base, message: `Dry run (nothing written): past replies in workspace${ws.ids.length === 1 ? '' : 's'} ${ws.ids.join(' + ')}: ${counts}` };
  if (!imported.length) return { ...base, message: `Past replies in workspace${ws.ids.length === 1 ? '' : 's'} ${ws.ids.join(' + ')}: ${counts}. Nothing to import${excludedTotal ? ` (${excludedText(picked.excluded)})` : ''}.` };

  // 2. Store (the same tables and sheet tabs a DiscoLike list uses). Batch 1; a retry inserts nothing twice.
  const sheets = createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl });
  await ctx.step('save', async () => {
    const c = await saveCompanies(ctx.db, listRec, 1, imported.map((x) => ({ company: x.company, fit: x.companyFit })));
    const k = await saveContacts(ctx.db, listRec, 1, imported.map((x) => ({ c: x.contact, fit: x.fit })));
    return { companies: c.inserted, contacts: k.inserted };
  });
  const sheet = await ctx.step('sheet', () => ensureCompanySheet(ctx.db, sheets, listRec, { title: `${plan.name || listRec} - past replies (engine)` }));
  await ctx.step('mirror-companies', () => mirrorCompanies(ctx.db, sheets, listRec));
  await ctx.step('contact-tabs', () => ensureContactTabs(ctx.db, sheets, listRec));
  await ctx.step('mirror-contacts', () => rewriteContactTabs(ctx.db, sheets, listRec));
  const url = `https://docs.google.com/spreadsheets/d/${sheet.sheetId}`;
  const summary = `${LIST_SOURCE_LABEL.past_replies}, workspace${ws.ids.length === 1 ? '' : 's'} ${ws.ids.join(' + ')} (${filtersText}): ${counts}.${excludedTotal ? `\nExcluded: ${excludedText(picked.excluded)}.` : ''}`;
  // 3. The Lead List's count fields (what the screens and the approval cards read). Never Engine Status / Action.
  await ctx.step('lead-list', () => at.update(LEAD_LISTS, listRec, {
    [F.sourceCount]: domains.size, [F.companyGood]: domains.size, [F.companyBad]: 0, [F.companySummary]: summary.slice(0, 5000),
    [F.contactGood]: imported.length, [F.contactBad]: 0, [F.contactSummary]: summary.slice(0, 5000), [F.sheetLink]: url,
    [F.engineMessage]: `Imported ${imported.length.toLocaleString('en-US')} past leads (${counts}). Next: your OK on approval 1, then Verify and Finalize.`,
  }));
  return { ...base, sheet: { url, tab: 'Contacts' }, message: `Imported ${imported.length.toLocaleString('en-US')} past leads from workspace${ws.ids.length === 1 ? '' : 's'} ${ws.ids.join(' + ')}: ${counts}.` };
};
