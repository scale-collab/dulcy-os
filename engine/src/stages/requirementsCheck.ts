// leadlist.requirements: a plan's requirements checked per company (Alex, 2026-12-02: "requirements should always be
// filters"; leadlist/requirements.ts).
//   mode "pipeline" (after Expand Companies, BEFORE contacts; the campaign pipeline queues it):
//     - a hard technology the saved filters already require needs nothing (every company has it);
//     - any other technology (a softer signal like the Meta pixel, or a hard one an older filter missed): DiscoLike's
//       vendor data for the usable companies (POST /v1/append dataset vendors: the same data its tech_stack filter uses);
//     - a requirement DiscoLike can't filter ("1,000+ reviews"): DiscoGen per company (company scope, the company's own
//       site and store pages; "unknown" stays unknown, nothing is invented);
//     then: a HARD requirement's clear fails are cut; a SOFT signal (Meta ads, reviews) is only counted: every company
//     is kept, nothing is ranked or cut (Alex 2026-12-02: "every extra requirement shrinks the list"); companies that
//     can't be verified for a hard one are kept and marked. The Lead List's company counts are updated
//     (Companies: X found → Y usable).
//   mode "recheck" (requirements-recheck <plan>, for a list built before this rule, e.g. Human Marketing's plan 9):
//     the same checks on the list's usable companies, then (apply) the cut companies' leads leave Final Direct /
//     Final Generic for a "Removed (requirements)" tab, the list counts are updated and approval 2 is refreshed.
//     Without apply: the checks run (prepaid credits, receipts: never paid twice) and only the counts are reported.
// Each company is checked once per requirement (lead_requirement_checks). Dry run (not in LIVE_STAGES): nothing paid;
// only what is already stored is counted.
import { createHash } from 'node:crypto';
import type { Stage } from './index.js';
import { NeedsReviewError, PermanentError, WaitError } from '../errors.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createSheetsClient } from '../providers/google.js';
import { F, LEAD_LISTS } from '../airtable/bridge.js';
import { sheetIdFrom } from '../sources/sheet.js';
import { taskState } from '../leadlist/contragen.js';
import type { LadderState } from '../leadlist/ladder.js';
import { discoGenRequest, discoGenVerdicts, planRequirements, recheckLine, toCheck, vendorVerdicts } from '../leadlist/requirements.js';
import { checkCounts, saveChecks, setNote, uncheckedDomains } from '../leadlist/requirementStore.js';

interface ReqInput { planId: number; mode?: 'pipeline' | 'recheck'; apply?: boolean; spend?: boolean }
const VENDOR_BATCH = 10_000;
const DISCOGEN_BATCH = 1_000;
const POLL_MS = 30_000;
const MAX_WAIT_MS = 6 * 60 * 60_000;
export const REMOVED_TAB = 'Removed (requirements)';
const FINAL_TABS = ['Final Direct', 'Final Generic'] as const;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const n0 = (x: number) => Math.round(x).toLocaleString('en-US');
const num = (v: unknown) => { const x = Number(Array.isArray(v) ? v[0] : v); return Number.isFinite(x) ? x : null; };
const text = (v: unknown) => String(Array.isArray(v) ? v[0] ?? '' : v ?? '').trim();
const normDomain = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/:?#]/)[0];

/** The domain of a Final tab row: its Domain column, else the email's domain. Pure. */
export function rowDomain(head: string[], row: string[]): string {
  const di = head.findIndex((h) => /^(?:domain|company domain|website)$/i.test(String(h).trim()));
  const d = di >= 0 ? normDomain(row[di]) : '';
  if (d) return d;
  const ei = head.findIndex((h) => /^email$/i.test(String(h).trim()));
  return ei >= 0 ? normDomain(String(row[ei] ?? '').split('@')[1] ?? '') : '';
}

/** Split Final tab rows into kept and removed (their company is in `cut`); header first in each. Pure. */
export function splitFinal(values: string[][], cut: Map<string, string>): { kept: string[][]; removed: string[][] } {
  const head = values[0] ?? [];
  const kept: string[][] = [head], removed: string[][] = [];
  for (const row of values.slice(1)) {
    if (!row.some((v) => String(v ?? '').trim())) continue;
    const why = cut.get(rowDomain(head, row));
    if (why) removed.push([...row.map((v) => String(v ?? '')), why]); else kept.push(row);
  }
  return { kept, removed };
}

export const requirementsCheckStage: Stage = async (ctx) => {
  const input = (ctx.job.input ?? {}) as unknown as ReqInput;
  const listId = ctx.job.record_id;
  if (!/^rec[A-Za-z0-9]{14}$/.test(listId)) throw new PermanentError(`"${listId}" is not a Lead Lists record ID`);
  const mode = input.mode ?? 'pipeline';
  const apply = mode === 'pipeline' ? true : input.apply === true;
  const spend = input.spend !== false && !ctx.dryRun;
  const cfg = ctx.cfg;

  // 1. The plan's requirements, the list's saved filters and counts.
  const start = await ctx.step('load', async () => {
    const p = (await ctx.db.query(`SELECT id, brief, plan_feedback, plan, ladder, state, decision2_rec FROM campaign_plans WHERE id=$1`, [input.planId])).rows[0];
    if (!p) throw new PermanentError(`campaign plan ${input.planId} not found`);
    let filters: Record<string, unknown> | null = null, fields: Record<string, unknown> = {};
    if (cfg.airtableApiKey) {
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const rec = await at.get(LEAD_LISTS, listId, [F.filtersJson, F.sheetLink, F.sourceCount, F.companyGood, F.companyBad, F.leads, F.finalDirect, F.finalGeneric]);
      fields = rec?.fields ?? {};
      try { const f = JSON.parse(text(fields[F.filtersJson])); filters = f && typeof f === 'object' && !Array.isArray(f) ? f : null; } catch { filters = null; }
    }
    const reqs = planRequirements({ brief: p.brief, plan_feedback: p.plan_feedback, plan: p.plan });
    const usable = Number((await ctx.db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1 AND tier <> 'Cut'`, [listId])).rows[0].n);
    return { plan: { id: p.id, plan: p.plan, ladder: p.ladder as LadderState | null, state: p.state as string, decision2_rec: p.decision2_rec as string | null }, filters, fields, reqs, usable };
  });
  if (!start.reqs.length) return { dryRun: ctx.dryRun, mode, requirements: [], message: 'No requirements in this plan: nothing to check.' };
  const check = toCheck(start.reqs, start.filters);

  // 2. The checks (prepaid credits; receipts per batch, scope record: never paid twice).
  const disco = createDiscoLikeClient({ apiKey: cfg.discoLikeApiKey, baseUrl: cfg.discoLikeBaseUrl });
  const notChecked: Record<string, number> = {};
  const tech = check.filter((r) => r.kind === 'tech');
  if (tech.length) {
    const todo = await ctx.step('vendors-plan', async () => {
      const per = await Promise.all(tech.map((r) => uncheckedDomains(ctx.db, listId, r.key)));
      return [...new Set(per.flat())];
    });
    if (!spend) for (const r of tech) notChecked[r.key] = (await uncheckedDomains(ctx.db, listId, r.key)).length;
    else for (let i = 0; i < todo.length; i += VENDOR_BATCH) {
      const part = todo.slice(i, i + VENDOR_BATCH);
      await ctx.step(`vendors-${i / VENDOR_BATCH}`, async () => {
        const rows = await ctx.paid({ scope: 'record', provider: 'discolike', units: part.length, callKey: `req-vendors:${hash(part)}`, run: () => disco.appendVendors(part), dryRunResult: () => [] as any[] });
        for (const r of tech) await saveChecks(ctx.db, listId, r.key, vendorVerdicts(r, part, rows), 'discolike-vendors');
        return { n: part.length };
      }, { timeoutMs: 15 * 60_000 });
    }
  }
  for (const r of check.filter((x) => x.kind !== 'tech')) {
    const todo = await ctx.step(`dg-plan-${r.key}`, () => uncheckedDomains(ctx.db, listId, r.key));
    if (!spend) { notChecked[r.key] = todo.length; continue; }
    const startedAt = await ctx.step(`dg-started-${r.key}`, async () => new Date().toISOString());
    for (let i = 0; i < todo.length; i += DISCOGEN_BATCH) {
      const part = todo.slice(i, i + DISCOGEN_BATCH);
      const b = `${r.key}-${i / DISCOGEN_BATCH}`;
      const seed = Object.fromEntries((await ctx.db.query(`SELECT domain, data->>'name' AS name FROM lead_companies WHERE list_id=$1 AND domain = ANY($2)`, [listId, part])).rows
        .filter((x) => x.name).map((x) => [x.domain, { company_name: x.name, officialWebsite: `https://${x.domain}` }]));
      const body = discoGenRequest(r, part, seed);
      const task = await ctx.step(`dg-submit-${b}`, () => ctx.paid({ scope: 'record', provider: 'discolike', units: part.length, callKey: `req-discogen:${r.key}:${hash(body)}`,
        run: async () => { const a = await disco.discoGenSubmit('process', body); const id = String(a?.task_id ?? a?.data?.task_id ?? a?.id ?? '').trim(); if (!id) throw new Error('DiscoGen did not return a task ID; outcome unknown'); return id; },
        dryRunResult: () => '' }));
      await ctx.step(`dg-poll-${b}`, async () => {
        const answer = await disco.discoGenStatus(task);
        const st = taskState([answer]);
        if (st.failed) throw new NeedsReviewError(`DiscoGen requirement check task ${task} failed: ${st.failed} (not resubmitted)`);
        if (!st.done) {
          if (Date.parse(startedAt) + MAX_WAIT_MS < Date.now()) throw new NeedsReviewError(`DiscoGen requirement check task ${task} still running after 6 hours`);
          throw new WaitError(`DiscoGen requirement check (${r.label}) task ${task}: ${String(answer?.status ?? answer?.data?.status ?? 'running')}`, POLL_MS);
        }
        await saveChecks(ctx.db, listId, r.key, discoGenVerdicts(r, part, answer), 'discogen');
        return { n: part.length };
      }, { timeoutMs: 10 * 60_000 });
    }
  }

  // 3. The Final tabs (recheck, after contacts): leads per company, so the cut is measured in leads.
  const sheetId = (() => { try { return sheetIdFrom(text(start.fields[F.sheetLink])); } catch { return ''; } })();
  const sheets = createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl });
  const finals = mode === 'recheck' && sheetId ? await ctx.step('read-final', async () => {
    const out: Record<string, string[][]> = {};
    for (const t of FINAL_TABS) { try { out[t] = await sheets.tab(sheetId, t); } catch { out[t] = []; } }
    return out;
  }) : null;
  const leadsAt = new Map<string, number>();
  if (finals) for (const t of FINAL_TABS) { const v = finals[t] ?? []; for (const row of v.slice(1)) { const d = rowDomain(v[0] ?? [], row); if (d) leadsAt.set(d, (leadsAt.get(d) ?? 0) + 1); } }
  const leadsNow = finals ? [...leadsAt.values()].reduce((a, b) => a + b, 0) : num(start.fields[F.leads]);

  // 4. Decide: a HARD requirement's clear fails are cut; a soft signal is only counted (Alex 2026-12-02: keep those
  //    companies, nothing ranked or cut, show the count on the card).
  const decided = await ctx.step('decide', async () => {
    const fails = async (key: string) => (await ctx.db.query(
      `SELECT rc.domain FROM lead_requirement_checks rc JOIN lead_companies c ON c.list_id=rc.list_id AND c.domain=rc.domain WHERE rc.list_id=$1 AND rc.key=$2 AND rc.verdict='fail' AND c.tier <> 'Cut'`, [listId, key])).rows.map((x) => x.domain as string);
    const cut = new Map<string, string>();
    for (const r of check.filter((x) => x.hard)) for (const d of await fails(r.key)) if (!cut.has(d)) cut.set(d, `Requirement not met: ${r.label}`);
    const counts = await checkCounts(ctx.db, listId);
    const lines: string[] = [];
    for (const r of check) {
      const c = counts[r.key] ?? { pass: 0, fail: 0, unknown: 0, cut: 0 };
      const checked = c.pass + c.fail + c.unknown;
      if (r.hard) {
        const mine = [...cut.entries()].filter(([, why]) => why.endsWith(r.label));
        const leads = finals ? mine.reduce((a, [d]) => a + (leadsAt.get(d) ?? 0), 0) : null;
        lines.push(recheckLine(r.label, { checked, pass: c.pass, fail: mine.length, unknown: c.unknown, notChecked: notChecked[r.key] ?? 0, leads }, apply));
      } else {
        lines.push(`${r.label} (counted only, not a filter, nobody cut): ${n0(c.pass)} of ${n0(checked)} companies${c.unknown ? ` · ${n0(c.unknown)} can't be verified` : ''}${notChecked[r.key] ? ` · ${n0(notChecked[r.key])} not checked` : ''}`);
      }
    }
    for (const r of start.reqs.filter((x) => !check.includes(x))) lines.push(`${r.label}: required by the company filters (every company has it); nothing to check`);
    return { cut: [...cut.entries()], lines };
  });
  const cut = new Map(decided.cut);
  const leadsCut = finals ? [...cut.keys()].reduce((a, d) => a + (leadsAt.get(d) ?? 0), 0) : 0;
  const usableAfter = start.usable - cut.size;
  const leadsAfter = leadsNow !== null ? leadsNow - leadsCut : null;
  const beforeAfter = `Before: ${n0(start.usable)} usable companies${leadsNow !== null ? `, ${n0(leadsNow)} leads` : ''} → after: ${n0(usableAfter)} companies${leadsAfter !== null && finals ? `, ${n0(leadsAfter)} leads` : ''}.`;
  const why = ctx.dryRun ? ' Dry run (leadlist.requirements is not in LIVE_STAGES): nothing checked or paid; only stored checks counted.' : !spend ? ' No new checks (--no-spend): only stored checks counted.' : '';

  if (!apply || ctx.dryRun) {
    return { dryRun: ctx.dryRun, mode, applied: false, wouldCut: cut.size, wouldRemoveLeads: leadsCut, usable: start.usable, usableAfter, leads: leadsNow, leadsAfter,
      message: [...decided.lines, beforeAfter, `Nothing changed on the list.${why}`].join('\n') };
  }

  // 5. Apply: the hard fails are cut (their contacts too); a company that can't be verified is kept and marked.
  await ctx.step('apply', async () => {
    await setNote(ctx.db, listId, '_error', '');
    for (const [d, why] of cut) {
      await ctx.db.query(`UPDATE lead_companies SET tier='Cut', reasons = reasons || $3::jsonb WHERE list_id=$1 AND domain=$2 AND tier <> 'Cut'`, [listId, d, JSON.stringify([why])]);
      await ctx.db.query(`UPDATE lead_contacts SET tier='Cut', reasons = reasons || $3::jsonb WHERE list_id=$1 AND domain=$2 AND tier <> 'Cut'`, [listId, d, JSON.stringify([why])]);
    }
    for (const r of check.filter((x) => x.hard)) {
      await ctx.db.query(`UPDATE lead_companies c SET signals = c.signals || $3::jsonb FROM lead_requirement_checks rc
        WHERE c.list_id=$1 AND rc.list_id=c.list_id AND rc.domain=c.domain AND rc.key=$2 AND rc.verdict='unknown' AND c.tier <> 'Cut' AND NOT (c.signals ? $4)`,
        [listId, r.key, JSON.stringify([`Not verified: ${r.label}`]), `Not verified: ${r.label}`]);
    }
    return { cut: cut.size };
  });

  // 6. Recheck: the cut companies' leads leave the Final tabs (kept in "Removed (requirements)").
  let finalCounts: { direct: number; generic: number; removed: number } | null = null;
  if (finals && sheetId && cut.size) {
    finalCounts = await ctx.step('write-final', async () => {
      const removed: string[][] = [];
      let header: string[] = [];
      const left: Record<string, number> = {};
      for (const t of FINAL_TABS) {
        const v = finals[t] ?? [];
        if (!v.length) { left[t] = 0; continue; }
        const s = splitFinal(v, cut);
        if (!header.length) header = [...(v[0] ?? []).map(String), 'Tab', 'Removed because'];
        removed.push(...s.removed.map((row) => [...row.slice(0, -1), t, row.at(-1)!]));
        await sheets.clearTab(sheetId, t);
        for (let i = 0; i < s.kept.length; i += 500) await sheets.writeRows(sheetId, t, i + 1, s.kept.slice(i, i + 500));
        left[t] = s.kept.length - 1;
      }
      await sheets.ensureTab(sheetId, REMOVED_TAB);
      let old: string[][] = [];
      try { old = await sheets.tab(sheetId, REMOVED_TAB); } catch { old = []; }
      const all = old.length ? [...old, ...removed] : [header, ...removed];
      await sheets.clearTab(sheetId, REMOVED_TAB);
      for (let i = 0; i < all.length; i += 500) await sheets.writeRows(sheetId, REMOVED_TAB, i + 1, all.slice(i, i + 500));
      return { direct: left['Final Direct'] ?? 0, generic: left['Final Generic'] ?? 0, removed: removed.length };
    }, { timeoutMs: 15 * 60_000 });
  }

  // 7. The Lead List counts (Companies: X found → Y usable; Final leads) and approval 2.
  if (cfg.airtableApiKey && cut.size) {
    await ctx.step('airtable', async () => {
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const usable = Number((await ctx.db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1 AND tier <> 'Cut'`, [listId])).rows[0].n);
      const found = num(start.fields[F.sourceCount]);
      const upd: Record<string, unknown> = { [F.companyGood]: usable };
      if (found && found > 0) { upd[F.companyBad] = Math.max(0, found - usable); upd[F.companyFitRate] = Math.round((usable / found) * 1000) / 1000; }
      if (finalCounts) { upd[F.finalDirect] = finalCounts.direct; upd[F.finalGeneric] = finalCounts.generic; upd[F.leads] = finalCounts.direct + finalCounts.generic; }
      await at.update(LEAD_LISTS, listId, upd);
      return { usable };
    });
  }
  let card = '';
  if (mode === 'recheck' && cfg.airtableApiKey && start.plan.decision2_rec && ['approval2', 'approval2_wait'].includes(start.plan.state)) {
    card = await ctx.step('card', async () => {
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const { refreshPlanCard } = await import('../agents/campaignPlan.js');
      return refreshPlanCard(ctx.db, at, cfg, start.plan.id);
    });
  }
  return { dryRun: false, mode, applied: true, cut: cut.size, removedLeads: finalCounts?.removed ?? leadsCut, usable: start.usable, usableAfter, leads: leadsNow, leadsAfter: finalCounts ? finalCounts.direct + finalCounts.generic : leadsAfter,
    message: [...decided.lines, beforeAfter, finalCounts ? `Final tabs rewritten; ${n0(finalCounts.removed)} leads moved to "${REMOVED_TAB}".` : '', card].filter(Boolean).join('\n') };
};
