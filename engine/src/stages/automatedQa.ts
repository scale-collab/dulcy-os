// leadlist.qa: "Run Automated QA" (the old n8n 06 workflow, run unchanged).
//   1. Normalize QA Project: the list + its linked campaigns' final copy (Direct/Generic) and the
//      declared custom variables;
//   2. Select QA Source Tab: Final Direct + Final Generic (the tabs Verify writes);
//   3. Apply QA Corrections by Email: combines the tabs and applies reviewed edits / quarantine
//      from an existing "QA Review" tab (written back to the source only when there are any);
//   4. Analyze QA Source: every row has the fields its copy needs (Company, Email, First Name for
//      direct, every {VARIABLE} in the copy, declared custom variables), no placeholder values,
//      Verification Status Good, no duplicate emails, a usable copy contract;
//   5. "QA Review" tab written (checks, issues, flagged rows or a 25-row sample);
//   6. Prepare QA Airtable Update: the same Airtable fields n8n saved (QA Status Passed/Failed,
//      Lead List Stage Ready on pass, counts, summary), minus n8n's own QA Action field.
// 2026-11-30 (Alex): one bad row no longer fails the whole list. When QA fails ONLY on a few rows' required values
// (no configuration issue, every row Good, no duplicates), the engine fixes them around the unchanged legacy code:
// a missing Company is looked up from real data (the sheet, then the company's website; never made up); a row
// still broken is set aside to "Contacts (Cut)" ("QA: …"), at most max(5, QA_AUTO_CUT_MAX_PCT % of rows). The fixed
// list is checked in memory first; only if it passes are the tabs written and the analysis run again
// (leadlist/qaFix.ts). Anything else fails exactly as before.
// No paid calls. Dry run: analysis only (and what the engine would fix), nothing written.
import type { Stage } from './index.js';
import { PermanentError } from '../errors.js';
import { ID_ONLY_LIST, hasListFields } from './enrichment.js';
import { columnLetter, createSheetsClient, type SheetsClient } from '../providers/google.js';
import { QA_NODES as N } from '../leadlist/legacy/qaNodes.js';
import { runNode, type Items } from '../leadlist/legacy/runNode.js';
import { LEAD_LIST_FIELDS } from '../leadlist/legacy/fieldNames.js';
import { CONTACT_COLUMNS } from '../leadlist/contactStore.js';
import {
  IGNORE_COMPANY, companyColumn, companyFromWebsite, companyOnly, cutLimit, cutReason, fixLine, normKey, planQaFix, rowDomain, rowMatches, usableValue,
  type Cut, type Fill, type FlaggedRow,
} from '../leadlist/qaFix.js';

interface QaInput { project: { id: string; fields: Record<string, unknown> }; campaigns: { records: Array<{ id: string; fields: Record<string, unknown> }> } }
type Ctx = Parameters<Stage>[0];

const legacy = async (name: string, input: Items, earlier: Record<string, Items> = {}, globals: Record<string, unknown> = {}) => {
  try { return await runNode(N[name], input, earlier, globals); } catch (e) { throw new PermanentError(`QA: ${String((e as Error).message ?? e)}`); }
};
const BY_NAME = Object.fromEntries(Object.entries(LEAD_LIST_FIELDS).map(([id, name]) => [name, id]));
const quote = (t: string) => `'${t.replace(/'/g, "''")}'`;
const verdict = (q: any) => ({ rows: q.rowCount, passed: q.structuralPass === true, rejected: q.rejectedRows, duplicates: q.duplicateCount, requiredPass: q.requiredPass, deliveryPass: q.deliveryPass, configurationIssues: q.configurationIssues ?? [] });
const text = (v: unknown) => String(v ?? '').trim();
/** Most website lookups in one QA run (8 at a time, 8 s each at most). */
const MAX_SITE_LOOKUPS = 100;

/** One tab with the fixes applied: found names filled in, set-aside rows left out. Rows already fixed match nothing. */
function applyFix(tab: string, values: string[][], fix: { fills: Fill[]; cuts: Cut[] }) {
  const head = values[0] ?? [];
  const ci = companyColumn(head);
  const fills = fix.fills.filter((f) => f.row.tab === tab), cuts = fix.cuts.filter((c) => c.row.tab === tab);
  let filled = 0, dropped = 0;
  const out: string[][] = [head];
  for (const row of values.slice(1)) {
    if (cuts.some((c) => rowMatches(head, row, c.row.cells))) { dropped++; continue; }
    const f = ci >= 0 && !usableValue(row[ci]) ? fills.find((x) => rowMatches(head, row, x.row.cells, IGNORE_COMPANY)) : undefined;
    if (f) { const r = [...row]; while (r.length <= ci) r.push(''); r[ci] = f.name; out.push(r); filled++; continue; }
    out.push(row);
  }
  return { values: out, filled, dropped };
}

/** domain → the Company name most rows give it, from a tab (only usable names). */
function namesFrom(values: string[][], into: Map<string, Map<string, number>>) {
  const head = (values[0] ?? []).map(normKey);
  const ci = head.findIndex((k) => k === 'company' || k === 'companyname');
  if (ci < 0) return;
  for (const row of values.slice(1)) {
    const cells: Record<string, string> = {};
    head.forEach((k, i) => { if (k && !(k in cells)) cells[k] = text(row[i]); });
    const d = rowDomain(cells), name = text(row[ci]);
    if (!d || !usableValue(name)) continue;
    const m = into.get(d) ?? new Map<string, number>(); m.set(name, (m.get(name) ?? 0) + 1); into.set(d, m);
  }
}

/**
 * For each flagged row: a Company-only row gets the name its domain has elsewhere in the list's own data (Final tabs,
 * Contacts, Engine Companies, the engine's saved companies and contacts), else on the company's own website. Rows
 * with no name found, or with other problems, are set aside. Free: sheet reads, database reads, plain page fetches.
 */
async function lookupCompanies(ctx: Ctx, sheets: SheetsClient, sheetId: string, rows: FlaggedRow[]): Promise<{ fills: Fill[]; cuts: Cut[] }> {
  const want = rows.filter(companyOnly).map((r) => ({ r, d: rowDomain(r.cells) }));
  const domains = [...new Set(want.map((x) => x.d).filter(Boolean))];
  const known = new Map<string, Map<string, number>>();
  if (domains.length) {
    const titles = new Set((await sheets.meta(sheetId)).sheets.map((s) => s.properties.title));
    for (const tab of ['Final Direct', 'Final Generic', 'Contacts', 'Engine Companies']) if (titles.has(tab)) namesFrom(await sheets.tab(sheetId, tab), known);
    const add = (d: string, name: unknown) => { const t = text(name); if (!d || !usableValue(t)) return; const m = known.get(d) ?? new Map<string, number>(); m.set(t, (m.get(t) ?? 0) + 1); known.set(d, m); };
    for (const x of (await ctx.db.query(`SELECT domain, data->>'name' AS name FROM lead_companies WHERE list_id=$1 AND lower(domain) = ANY($2::text[])`, [ctx.job.record_id, domains])).rows) add(String(x.domain).toLowerCase(), x.name);
    for (const x of (await ctx.db.query(`SELECT lower(domain) AS domain, data->>'company_name' AS name FROM lead_contacts WHERE list_id=$1 AND lower(domain) = ANY($2::text[])`, [ctx.job.record_id, domains])).rows) add(String(x.domain), x.name);
  }
  const best = (d: string) => [...(known.get(d) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1])[0]?.[0];
  const site = new Map<string, string>();
  const toFetch = domains.filter((d) => !best(d)).slice(0, MAX_SITE_LOOKUPS);
  for (let i = 0; i < toFetch.length; i += 8) {
    await Promise.all(toFetch.slice(i, i + 8).map(async (d) => { site.set(d, await companyFromWebsite(d)); }));
  }
  const fills: Fill[] = [], cuts: Cut[] = [];
  for (const r of rows) {
    if (!companyOnly(r)) { cuts.push({ row: r, reason: cutReason(r.flags, false) }); continue; }
    const d = rowDomain(r.cells);
    const fromSheet = d ? best(d) : undefined, fromSite = d ? site.get(d) : '';
    if (fromSheet) fills.push({ row: r, domain: d, name: fromSheet, source: 'sheet' });
    else if (fromSite) fills.push({ row: r, domain: d, name: fromSite, source: 'website' });
    else cuts.push({ row: r, reason: d ? cutReason(r.flags, true) : `${cutReason(r.flags, false)}, no domain to look it up` });
  }
  return { fills, cuts };
}

/**
 * Write the fixes. Each part is safe to run again (a retry finds the rows already fixed and changes nothing):
 *   1. found names: Company cell in the Final tab row, in the Contacts tab row (same email) and on the engine's
 *      saved contact (so a later rewrite of the Contacts tab keeps it);
 *   2. set-aside rows: marked on the engine's saved contact (qa_cut: a later Contacts rewrite keeps them in Cut),
 *      added to "Contacts (Cut)" (once), then left out of their Final tab (one write per tab, padded with blank
 *      rows to the old height, so a row is never in neither place).
 */
async function writeFix(ctx: Ctx, sheets: SheetsClient, sheetId: string, fix: { fills: Fill[]; cuts: Cut[] }) {
  const listId = ctx.job.record_id;
  const titles = new Set((await sheets.meta(sheetId)).sheets.map((s) => s.properties.title));
  let filledCells = 0, cutAdded = 0, removed = 0;
  // 1. Found names.
  if (fix.fills.length) {
    const ranges: Array<{ range: string; values: string[][] }> = [];
    for (const tab of [...new Set(fix.fills.map((f) => f.row.tab))]) {
      const values = await sheets.tab(sheetId, tab), head = values[0] ?? [], ci = companyColumn(head);
      if (ci < 0) continue;
      values.slice(1).forEach((row, i) => {
        if (usableValue(row[ci])) return;
        const f = fix.fills.find((x) => x.row.tab === tab && rowMatches(head, row, x.row.cells, IGNORE_COMPANY));
        if (f) ranges.push({ range: `${quote(tab)}!${columnLetter(ci)}${i + 2}`, values: [[f.name]] });
      });
    }
    if (titles.has('Contacts')) {
      const values = await sheets.tab(sheetId, 'Contacts'), head = (values[0] ?? []).map(normKey);
      const ei = head.findIndex((k) => k === 'email' || k === 'emailaddress'), ci = head.findIndex((k) => k === 'company' || k === 'companyname');
      if (ei >= 0 && ci >= 0) values.slice(1).forEach((row, i) => {
        const f = fix.fills.find((x) => x.row.email && x.row.email === text(row[ei]).toLowerCase());
        if (f && !usableValue(row[ci])) ranges.push({ range: `${quote('Contacts')}!${columnLetter(ci)}${i + 2}`, values: [[f.name]] });
      });
    }
    await sheets.writeRanges(sheetId, ranges);
    filledCells = ranges.length;
    for (const f of fix.fills) {
      if (!f.row.email) continue;
      const saved = (await ctx.db.query(`SELECT email, data->>'company_name' AS name FROM lead_contacts WHERE list_id=$1 AND lower(email)=$2`, [listId, f.row.email])).rows;
      for (const s of saved) if (!usableValue(s.name)) await ctx.db.query(`UPDATE lead_contacts SET data = jsonb_set(data, '{company_name}', to_jsonb($3::text)) WHERE list_id=$1 AND email=$2`, [listId, s.email, f.name]);
    }
  }
  // 2. Set-aside rows.
  if (fix.cuts.length) {
    const saved = new Map<string, { tier: string; batch: number }>();
    for (const c of fix.cuts) {
      if (!c.row.email) continue;
      const q = await ctx.db.query(`UPDATE lead_contacts SET qa_cut=$3 WHERE list_id=$1 AND lower(email)=$2 RETURNING tier, batch`, [listId, c.row.email, c.reason]);
      if (q.rows[0]) saved.set(c.row.email, { tier: q.rows[0].tier, batch: Number(q.rows[0].batch) });
    }
    const CUT = 'Contacts (Cut)';
    if (!titles.has(CUT)) await sheets.ensureTab(sheetId, CUT);
    let existing = titles.has(CUT) ? await sheets.tab(sheetId, CUT) : [];
    if (!existing.length || !existing[0].some((h) => text(h))) { await sheets.writeRows(sheetId, CUT, 1, [CONTACT_COLUMNS]); existing = [CONTACT_COLUMNS]; }
    const head = existing[0].map(normKey), col = (k: string) => head.indexOf(k);
    const idOf = (cells: Record<string, string>) => (cells.email || ['firstname', 'lastname', 'company', 'domain'].map((k) => cells[k] ?? '').join('|')).toLowerCase();
    const have = new Set(existing.slice(1).filter((r) => text(r[col('cutreasons')]).includes('QA:')).map((r) => {
      const cells: Record<string, string> = {}; head.forEach((k, i) => { if (k && !(k in cells)) cells[k] = text(r[i]); });
      return idOf(cells);
    }));
    const add: string[][] = [];
    for (const c of fix.cuts) {
      const v = c.row.cells, s = saved.get(c.row.email);
      if (have.has(idOf({ ...v, email: c.row.email }))) continue;
      const name = [v.firstname, v.lastname].filter(Boolean).join(' ');
      const byKey: Record<string, string> = { email: v.email ?? '', firstname: v.firstname ?? '', lastname: v.lastname ?? '', name, title: v.title ?? '', company: v.company ?? '', domain: v.domain ?? '', linkedinurl: v.linkedinurl ?? '', country: v.country ?? '', state: v.state ?? '', tier: s?.tier ?? '', cutreasons: c.reason, batch: s ? String(s.batch) : '' };
      add.push(head.map((k) => byKey[k] ?? ''));
    }
    if (add.length) await sheets.writeRows(sheetId, CUT, existing.length + 1, add);
    cutAdded = add.length;
    for (const tab of [...new Set(fix.cuts.map((c) => c.row.tab))]) {
      const values = await sheets.tab(sheetId, tab);
      const r = applyFix(tab, values, { fills: [], cuts: fix.cuts });
      if (!r.dropped) continue;
      const width = Math.max(...values.map((x) => x.length));
      const padded = r.values.map((x) => Array.from({ length: width }, (_, i) => x[i] ?? ''));
      while (padded.length < values.length) padded.push(Array(width).fill(''));
      await sheets.writeRows(sheetId, tab, 1, padded);
      removed += r.dropped;
    }
  }
  return { filledCells, cutAdded, removed };
}

export const automatedQaStage: Stage = async (ctx) => {
  const input = ctx.job.input as unknown as QaInput;
  if (!input?.project?.id) throw new PermanentError('input.project (the Lead List record by field name) is required');
  if (!hasListFields(input.project)) throw new PermanentError(ID_ONLY_LIST);
  const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });
  const startedAt = await ctx.step('started', async () => new Date().toISOString());

  // The legacy chain, unchanged. `fix` (in memory only) fills found names and leaves set-aside rows out, to check
  // the fixes make QA pass before anything is written.
  const analyze = async (fix?: { fills: Fill[]; cuts: Cut[] }) => {
    const norm = await legacy('Normalize QA Project', [input.campaigns ?? { records: [] }], { 'Get QA Project': [input.project], 'Validate QA Request': [{ recordId: input.project.id }] });
    const p = norm[0];
    const meta = await sheets.meta(p.sheetId);
    const sel = await legacy('Select QA Source Tab', [{ sheets: meta.sheets }], { 'Normalize QA Project': norm });
    const s = sel[0];
    const valueRanges = [];
    let filled = 0, dropped = 0;
    for (const tab of s.sourceTabs as string[]) {
      let values = await sheets.tab(p.sheetId, tab);
      if (fix) { const r = applyFix(tab, values, fix); values = r.values; filled += r.filled; dropped += r.dropped; }
      valueRanges.push({ range: `${quote(tab)}!A1:ZZ`, values });
    }
    const enriched = [{ valueRanges }];
    const review = [{ values: s.hasQAReview ? await sheets.tab(p.sheetId, 'QA Review') : [[valueRanges[0]?.values?.[0]?.[0] ?? '']] }];
    const directive = (review[0].values as string[][]).some((r) => r.some((c) => String(c ?? '').trim() === 'QUARANTINE_REQUIRED_FIELDS_V1'));
    const archive = [{ values: directive ? await sheets.tab(p.sheetId, 'QA Quarantine') : [] }];
    const applied = await legacy('Apply QA Corrections by Email', review, { 'Read Enriched Leads for QA': enriched, 'Read Existing QA Corrections': review, 'Select QA Source Tab': sel, 'Normalize QA Project': norm, 'Read QA Quarantine Archive': archive });
    const a = applied[0];
    const rows = await legacy('Prepare QA Source Rows', applied, { 'Select QA Source Tab': sel });
    const contacts = s.enrichmentSkipped ? [{ values: await sheets.tab(p.sheetId, 'Contacts') }] : [{}];
    const merged = await legacy('Merge Verified Good with Contacts', contacts, { 'Prepare QA Source Rows': rows, 'Select QA Source Tab': sel });
    const an = await legacy('Analyze QA Source', merged, { 'Normalize QA Project': norm });
    const en = await legacy('Analyze Enriched Leads', an, { 'Select QA Source Tab': sel });
    // Reviewed corrections / quarantine are written back only when there are any (n8n otherwise
    // re-wrote one header cell per tab, which changes nothing).
    const writes = (a.qaCorrectionsApplied > 0 || a.qaQuarantine) ? (a.qaSourceWriteData ?? []) : [];
    return { p: en[0], writes, filled, dropped };
  };
  let analysis = await ctx.step('analyze', () => analyze(), { timeoutMs: 10 * 60_000 });

  // QA failed only on a few rows' required values: fix them (real data only) and pass, when the fixed list passes
  // and the set-aside rows are within the limit. Otherwise exactly as before.
  let fixed: { line: string; fills: number; cuts: number } | undefined;
  let fixNote = '';
  if (!analysis.p.structuralPass) {
    const plan = planQaFix(analysis.p);
    if (plan.ok) {
      const found = await ctx.step('qa-fix-lookup', () => lookupCompanies(ctx, sheets, analysis.p.sheetId, plan.rows), { timeoutMs: 5 * 60_000 });
      const limit = cutLimit(Number(analysis.p.rowCount), ctx.cfg.qaAutoCutMaxPct);
      if (found.cuts.length > limit) fixNote = `${found.cuts.length} rows would have to be set aside, more than the ${limit} allowed (max(5, ${ctx.cfg.qaAutoCutMaxPct}% of rows)); fix them in the sheet, then run QA again.`;
      else {
        const check = await ctx.step('qa-fix-check', () => analyze(found), { timeoutMs: 10 * 60_000 });
        if (!(check.p.structuralPass && check.dropped === found.cuts.length && check.filled >= found.fills.length)) fixNote = 'the engine\'s fixes would not make QA pass; fix the flagged rows in the sheet, then run QA again.';
        else if (ctx.dryRun) {
          const line = fixLine(found.fills, found.cuts, Number(check.p.rowCount), false);
          return { dryRun: true, qa: verdict(check.p), fix: { fills: found.fills.length, cuts: found.cuts.length, line }, summary: check.p.summary, message: `dry run: ${line} Nothing written.` };
        } else {
          await ctx.step('qa-fix-write', () => writeFix(ctx, sheets, analysis.p.sheetId, found), { timeoutMs: 10 * 60_000 });
          analysis = await ctx.step('analyze-after-fix', () => analyze(), { timeoutMs: 10 * 60_000 });
          fixed = { line: fixLine(found.fills, found.cuts, Number(analysis.p.rowCount), analysis.p.structuralPass === true), fills: found.fills.length, cuts: found.cuts.length };
          analysis.p.summary = `${fixed.line}\n${analysis.p.summary}`;
          if (Array.isArray(analysis.p.qaValues)) analysis.p.qaValues.splice(1, 0, ['Engine fixes', 'INFO', fixed.line]);
        }
      }
    }
  }

  const q = analysis.p;
  const head = verdict(q);
  if (ctx.dryRun) return { dryRun: true, qa: head, summary: q.summary, message: `dry run: QA would be ${head.passed ? 'Passed' : 'Failed'} (${head.rows} rows, ${head.rejected} flagged)${fixNote ? `; not fixed by the engine: ${fixNote}` : ''}; nothing written` };

  const link = await ctx.step('write-review', async () => {
    if (analysis.writes.length) await sheets.writeRanges(q.sheetId, analysis.writes);
    await sheets.ensureTab(q.sheetId, 'QA Review');
    await sheets.clearTab(q.sheetId, 'QA Review');
    await sheets.writeRows(q.sheetId, 'QA Review', 1, (q.qaValues as unknown[][]).map((r) => r.map((v) => (typeof v === 'number' ? v : String(v ?? '')))));
    const tab = (await sheets.meta(q.sheetId)).sheets.find((x) => x.properties.title === 'QA Review');
    if (!tab) throw new PermanentError('Google Sheets did not return the QA Review tab ID.');
    return { qaSheetId: tab.properties.sheetId, qaSheetUrl: `https://docs.google.com/spreadsheets/d/${q.sheetId}/edit#gid=${tab.properties.sheetId}` };
  });

  const fields = await ctx.step('airtable-fields', async () => {
    const upd = await legacy('Prepare QA Airtable Update', [{}], { 'Resolve QA Review Link': [{ ...q, ...link }], 'Mark QA Running': [{ fields: { 'Processing Started At': startedAt } }] }, { $execution: { id: `engine-job-${ctx.job.id}` } });
    const named = { ...(upd[0]?.body?.fields ?? {}) } as Record<string, unknown>;
    delete named['QA Action']; // n8n's own trigger field; the engine never touches it
    const byId: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(named)) {
      const id = BY_NAME[name];
      if (!id) throw new PermanentError(`QA: unknown Lead Lists field "${name}"`);
      byId[id] = v;
    }
    return byId;
  });

  const first = String(q.summary ?? '').split('\n')[0];
  const message = fixed ? `${fixed.line} QA Review: ${link.qaSheetUrl}` : `${first}${fixNote ? ` Not fixed by the engine: ${fixNote}` : ''} QA Review: ${link.qaSheetUrl}`;
  return { dryRun: false, qa: head, ...(fixed ? { fix: fixed } : {}), summary: q.summary, sheet: { url: link.qaSheetUrl, tab: 'QA Review' }, airtableFields: fields, message };
};
