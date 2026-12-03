// The Lead List SEG filter (Alex 2026-11-30: "if 50% of the bounces are custom mail servers, then we just exclude
// custom mail servers from the list, which is an option when we create campaigns"). The option is the Lead List's
// SEG Rule + SEG Providers (Lead List Center → Exclude SEGs). Until now nothing read them (research/map-lead-list.md).
//
// Applied at the start of Verify and Finalize, before anything goes to MillionVerifier or LeadMagic, so a cut contact
// never costs a credit:
//   1. each row's email domain (no email: the company domain) → MX lookup (cached, 16 at a time, time limit);
//   2. the MX → the SEG Providers word with the SAME classifier as the bounce breakdown (campaign/mailSystem.ts);
//   3. the rule: Exclude Selected = drop the ticked providers; Include Selected = keep only the ticked providers;
//      Review Selected = keep everything, count the ticked ones for a person to look at; Allow All / empty = off.
//      An unknown rule or provider is ignored with a warning. A domain DNS gave no answer for is NEVER cut (unknown).
import type { Db } from '../db/pool.js';
import type { InputRow } from '../verify/rules.js';
import { LIST_EXCLUSION, SEG_PROVIDERS, SEG_RULES, mailSystemOf, type MxAnswer } from '../campaign/mailSystem.js';

export type SegMode = 'off' | 'exclude' | 'include' | 'review';
export interface SegPlan { rule: string; mode: SegMode; providers: string[]; warnings: string[] }

const text = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as { name?: unknown }).name ?? '') : String(v)).trim();

/** The list's SEG Rule (single select) and SEG Providers (multi select) as Airtable returns them → what to do. Pure. */
export function segPlan(ruleRaw: unknown, providersRaw: unknown): SegPlan {
  const rule = text(Array.isArray(ruleRaw) ? ruleRaw[0] : ruleRaw);
  const raw = (Array.isArray(providersRaw) ? providersRaw : providersRaw ? [providersRaw] : []).map(text).filter(Boolean);
  const warnings: string[] = [];
  const known = new Set<string>(SEG_PROVIDERS);
  const providers = [...new Set(raw.filter((p) => known.has(p)))];
  const odd = raw.filter((p) => !known.has(p));
  if (odd.length) warnings.push(`${LIST_EXCLUSION.providers} has a choice the engine does not know (${odd.join(', ')}): ignored`);
  const mode: SegMode = rule === 'Exclude Selected' ? 'exclude' : rule === 'Include Selected' ? 'include' : rule === 'Review Selected' ? 'review' : 'off';
  if (rule && !(SEG_RULES as readonly string[]).includes(rule)) warnings.push(`${LIST_EXCLUSION.rule} "${rule}" is not a rule the engine knows: nothing cut`);
  if (mode !== 'off' && !providers.length) {
    warnings.push(`${LIST_EXCLUSION.rule} is ${rule} but no ${LIST_EXCLUSION.providers} are ticked: nothing ${mode === 'review' ? 'flagged' : 'cut'}`);
    return { rule, mode: 'off', providers, warnings };
  }
  return { rule, mode, providers, warnings };
}

/** What the rule does with one contact whose mail system is `provider` ('' = unknown: always kept). Pure. */
export function segDecision(plan: Pick<SegPlan, 'mode' | 'providers'>, provider: string): 'cut' | 'review' | 'keep' {
  if (!provider || plan.mode === 'off') return 'keep';
  const ticked = plan.providers.includes(provider);
  if (plan.mode === 'exclude') return ticked ? 'cut' : 'keep';
  if (plan.mode === 'include') return ticked ? 'keep' : 'cut';
  return ticked ? 'review' : 'keep';
}

/** The domain whose mail system decides a row: the email's, else the company domain (LeadMagic looks for an email there). */
export function rowDomain(row: InputRow): string {
  const email = text(row.email).toLowerCase();
  const at = email.lastIndexOf('@');
  if (at > 0) return email.slice(at + 1);
  return text(row.domain).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
}

export interface SegReport {
  rule: string; mode: SegMode; providers: string[];
  /** Rows looked at (people and company inboxes; set-aside personal emails are never verified and not counted). */
  rows: number; domains: number;
  cut: number; cutBy: Record<string, number>;
  review: number; reviewBy: Record<string, number>;
  /** Rows whose mail system is unknown (no MX, or DNS gave no answer): kept. dnsFailed = domains DNS did not answer. */
  unknown: number; dnsFailed: number;
  /** Mail systems of every row looked at (SEG Providers words; '' as "Unknown"). */
  mailSystems: Record<string, number>;
  warnings: string[];
  line: string;
}
export interface SegResult { kept: InputRow[]; cut: { row: InputRow; provider: string }[]; providerOf: Map<string, string>; report: SegReport }

const sorted = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const list = (m: Record<string, number>) => sorted(m).map(([k, v]) => `${k} ${v.toLocaleString('en-US')}`).join(', ');

/** The one line for Engine Message and HQ: "SEG filter: 312 cut (Custom Mail Server 290, StackCP 22)". Pure. */
export function segLine(r: Pick<SegReport, 'mode' | 'rule' | 'providers' | 'cut' | 'cutBy' | 'review' | 'reviewBy' | 'unknown' | 'dnsFailed' | 'warnings'>): string {
  const warn = r.warnings.length ? ` (${r.warnings.join('; ')})` : '';
  if (r.mode === 'off') return r.rule && r.rule !== 'Allow All' || r.warnings.length ? `SEG filter off${warn}` : '';
  const unk = r.unknown ? `; ${r.unknown.toLocaleString('en-US')} unknown mail system kept${r.dnsFailed ? ` (${r.dnsFailed.toLocaleString('en-US')} domain${r.dnsFailed === 1 ? '' : 's'} with no DNS answer)` : ''}` : '';
  if (r.mode === 'review') return `SEG filter (Review Selected: ${r.providers.join(', ')}): ${r.review.toLocaleString('en-US')} to review, none cut${r.review ? ` (${list(r.reviewBy)})` : ''}${unk}${warn}`;
  const how = r.mode === 'include' ? `Include Selected: only ${r.providers.join(', ')}` : `Exclude Selected: ${r.providers.join(', ')}`;
  return `SEG filter (${how}): ${r.cut.toLocaleString('en-US')} cut${r.cut ? ` (${list(r.cutBy)})` : ''}${unk}${warn}`;
}

/**
 * Apply the plan to lead rows. `lookup` gives the MX answers for the domains (campaign/mailSystem.ts lookupMx).
 * Rows of type "excluded" (personal emails set aside, never verified) pass through. Never cuts an unknown mail system.
 */
export async function applySegFilter(rows: InputRow[], plan: SegPlan, lookup: (domains: string[]) => Promise<Map<string, MxAnswer>>): Promise<SegResult> {
  const base = { rule: plan.rule, mode: plan.mode, providers: plan.providers, warnings: plan.warnings };
  const counted = rows.filter((r) => text(r.type).toLowerCase() !== 'excluded');
  if (plan.mode === 'off') {
    const report = { ...base, rows: counted.length, domains: 0, cut: 0, cutBy: {}, review: 0, reviewBy: {}, unknown: 0, dnsFailed: 0, mailSystems: {}, line: '' };
    return { kept: rows, cut: [], providerOf: new Map(), report: { ...report, line: segLine(report) } };
  }
  const domains = [...new Set(counted.map(rowDomain).filter(Boolean))];
  const answers = await lookup(domains);
  const providerOfDomain = new Map<string, string>();
  let dnsFailed = 0;
  for (const d of domains) {
    const a = answers.get(d) ?? { mx: '', status: 'fail' as const };
    if (a.status === 'fail') dnsFailed++;
    providerOfDomain.set(d, a.status === 'ok' ? mailSystemOf(a.mx, d).choice : '');
  }
  const warnings = [...plan.warnings];
  if (domains.length >= 20 && [...providerOfDomain.values()].every((p) => !p)) warnings.push(`no mail system found for any of the ${domains.length} domains (DNS problem?): nothing cut; run Verify and Finalize again later (verified emails are not paid twice)`);
  const kept: InputRow[] = [];
  const cut: SegResult['cut'] = [];
  const providerOf = new Map<string, string>();
  const cutBy: Record<string, number> = {}, reviewBy: Record<string, number> = {}, mailSystems: Record<string, number> = {};
  let review = 0, unknown = 0;
  for (const row of rows) {
    if (text(row.type).toLowerCase() === 'excluded') { kept.push(row); continue; }
    const p = providerOfDomain.get(rowDomain(row)) ?? '';
    const email = text(row.email).toLowerCase();
    if (email) providerOf.set(email, p);
    mailSystems[p || 'Unknown'] = (mailSystems[p || 'Unknown'] ?? 0) + 1;
    if (!p) unknown++;
    const d = segDecision(plan, p);
    if (d === 'cut') { cut.push({ row, provider: p }); cutBy[p] = (cutBy[p] ?? 0) + 1; continue; }
    if (d === 'review') { review++; reviewBy[p] = (reviewBy[p] ?? 0) + 1; }
    kept.push(row);
  }
  const report: SegReport = { ...base, warnings, rows: counted.length, domains: domains.length, cut: cut.length, cutBy, review, reviewBy, unknown, dnsFailed, mailSystems, line: '' };
  report.line = segLine(report);
  return { kept, cut, providerOf, report };
}

/** "SEG excluded: Custom Mail Server": the reason a SEG-cut contact shows in Contacts (Cut). */
export const segReason = (provider: string) => `SEG excluded: ${provider}`;

/**
 * Contacts an earlier Verify cut for SEG (moved to Contacts (Cut), so the sheet's Contacts tab no longer has them):
 * back as rows, so today's rule decides again (a changed rule puts them back). Only rows not already given.
 */
export async function segCutRows(db: Db, listId: string, have: Set<string>): Promise<InputRow[]> {
  return cutContactRows(db, listId, have, 'seg_cut IS NOT NULL');
}

/** Contacts of the list matching `cond` (a fixed SQL condition, never user input), as Verify input rows. */
export async function cutContactRows(db: Db, listId: string, have: Set<string>, cond: 'seg_cut IS NOT NULL' | 'verify_cut IS NOT NULL'): Promise<InputRow[]> {
  const r = await db.query(`SELECT email, data FROM lead_contacts WHERE list_id=$1 AND ${cond} AND tier <> 'Cut' AND qa_cut IS NULL ORDER BY batch, seq`, [listId]);
  const out: InputRow[] = [];
  for (const x of r.rows) {
    const email = String(x.email ?? '').toLowerCase();
    if (!email || have.has(email)) continue;
    const c = (x.data ?? {}) as Record<string, unknown>;
    const parts = text(c.name).split(/\s+/).filter(Boolean);
    out.push({ type: 'direct', email, firstName: text(c.first_name) || parts[0] || '', lastName: text(c.last_name) || parts.slice(1).join(' '), title: text(c.title), company: text(c.company_name), domain: text(c.domain).toLowerCase(), linkedin: text(c.linkedin_url), country: text(c.person_country), state: text(c.person_state) });
  }
  return out;
}

/**
 * Save the result on the list's own contacts (mail provider; SEG cut or not) and the list's last SEG report.
 * Returns how many contacts changed between kept and SEG-cut (the contact tabs are rewritten only when some did).
 * Rule off: every earlier SEG cut of the list is lifted.
 */
export async function storeSegResult(db: Db, listId: string, res: SegResult): Promise<{ changed: number }> {
  let changed = 0;
  if (res.report.mode === 'off') {
    changed = (await db.query(`UPDATE lead_contacts SET seg_cut = NULL WHERE list_id=$1 AND seg_cut IS NOT NULL`, [listId])).rowCount ?? 0;
  } else {
    const cutOf = new Map(res.cut.map((c) => [text(c.row.email).toLowerCase(), c.provider]));
    const emails = [...res.providerOf.keys()];
    for (let i = 0; i < emails.length; i += 5000) {
      const part = emails.slice(i, i + 5000);
      // `old` is read before the update (same statement snapshot), so each row says whether its SEG cut changed.
      const q = await db.query(
        `WITH u AS (SELECT * FROM unnest($2::text[], $3::text[], $4::text[]) AS u(e, p, c)),
              old AS (SELECT k.email, k.seg_cut FROM lead_contacts k JOIN u ON lower(k.email) = u.e WHERE k.list_id = $1)
         UPDATE lead_contacts k SET mail_provider = u.p, seg_cut = NULLIF(u.c, '')
           FROM u, old
          WHERE k.list_id = $1 AND k.email = old.email AND lower(k.email) = u.e
          RETURNING (old.seg_cut IS DISTINCT FROM NULLIF(u.c, '')) AS changed`,
        [listId, part, part.map((e) => res.providerOf.get(e) ?? ''), part.map((e) => cutOf.get(e) ?? '')]);
      changed += q.rows.filter((x) => x.changed).length;
    }
  }
  await db.query(
    `INSERT INTO lead_list_seg (list_id, rule, providers, report, line, updated_at) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5, now())
     ON CONFLICT (list_id) DO UPDATE SET rule = EXCLUDED.rule, providers = EXCLUDED.providers, report = EXCLUDED.report, line = EXCLUDED.line, updated_at = now()`,
    [listId, res.report.rule, JSON.stringify(res.report.providers), JSON.stringify(res.report), res.report.line]);
  return { changed };
}

/** The last SEG filter line of each list (HQ list view). */
export async function segLines(db: Db, listIds: string[]): Promise<Map<string, string>> {
  if (!listIds.length) return new Map();
  const r = await db.query(`SELECT list_id, line FROM lead_list_seg WHERE list_id = ANY($1::text[]) AND line <> ''`, [listIds]);
  return new Map(r.rows.map((x) => [String(x.list_id), String(x.line)]));
}

// ---------- From a brief to the SEG fields (campaign plans: agents/campaignPlan.ts) ----------
type SegProviderName = (typeof SEG_PROVIDERS)[number];
const EXCLUDE_WORDS = /\b(exclude[sd]?|excluding|remove|removing|skip|skipping|drop|dropping|cut|cutting|avoid|avoiding|no|without|filter(?:ing)? out|leave out|keep out|don'?t (?:send|email))\b/i;
const MAIL_WORDS = /\b(mail|e-?mail|servers?|segs?|gateways?|mx|hosts?|hosting|inbox(?:es)?)\b/i;
const NAMED: [SegProviderName, RegExp][] = [
  ['Custom Mail Server', /\bcustom(?:[\s-]+(?:e-?mail|mail))?[\s-]+(?:servers?|hosts?)\b|\bself[\s-]?hosted\b|\bsmall (?:e-?mail |mail )?(?:hosts?|servers?)\b|\bcpanel\b/i],
  ['StackCP', /\bstack\s?cp\b/i], ['Mimecast', /\bmimecast\b/i], ['Proofpoint', /\bproofpoint\b/i], ['Barracuda', /\bbarracuda\b/i],
  ['Zoho', /\bzoho\b/i], ['Cloudflare', /\bcloudflare\b/i],
  ['Outlook', /\b(outlook|office\s?365|microsoft\s?365|o365)\b/i], ['Google', /\b(google workspace|g\s?suite|gmail)\b/i],
];
/**
 * The SEG Providers a brief asks to exclude, e.g. "exclude custom mail servers" → ["Custom Mail Server"]; "no SEGs" →
 * the named gateways (Mimecast, Proofpoint, Barracuda, Other). Only clauses that say exclude / remove / no AND talk about
 * mail (so "exclude companies on Google Ads" is not "exclude Google"). [] when the brief asks for nothing. Pure.
 */
export function segFromBrief(brief: string): SegProviderName[] {
  const out = new Set<SegProviderName>();
  for (const clause of String(brief ?? '').split(/[.;\n!?]+/)) {
    if (!EXCLUDE_WORDS.test(clause) || !MAIL_WORDS.test(clause)) continue;
    for (const [name, re] of NAMED) if (re.test(clause)) out.add(name);
    if (/\b(segs?|(?:e-?mail )?security gateways?)\b/i.test(clause)) for (const n of ['Mimecast', 'Proofpoint', 'Barracuda', 'Other'] as const) out.add(n);
  }
  return SEG_PROVIDERS.filter((p) => out.has(p));
}

/**
 * Standing mail-system exclusions a client file sets for EVERY new list of that client (Alex 2026-12-03: the Cartel skips
 * custom / small mail servers while its sending domains are on SURBL). Only lines that start with "Standing list rule:"
 * count, so other talk about exclusions in the file is never read as one. Pure.
 */
export function standingSegRules(clientFileText: string | null | undefined): SegProviderName[] {
  const lines = String(clientFileText ?? '').split('\n').filter((l) => /^\s*(?:[-*]\s*)?(?:\*\*)?standing list rule:/i.test(l));
  return segFromBrief(lines.join('\n'));
}

/**
 * The targeting text without its mail-system exclusions ("Exclude recipients on Custom Mail Servers."). Those are applied
 * by the SEG filter after Verify, never by the company filters: left in the targeting, the filter step read one as a
 * technology filter and stopped (plan 33, 2026-12-03, "Technology targeting needs review"). Pure.
 */
export function withoutMailExclusions(text: string): string {
  const sentences = String(text ?? '').split(/(?<=[.;!?])\s+|\n+/);
  const mailItem = (item: string) => MAIL_WORDS.test(item) && (NAMED.some(([, re]) => re.test(item)) || /\b(segs?|security gateways?)\b/i.test(item));
  const out: string[] = [];
  for (const sentence of sentences) {
    if (!segFromBrief(sentence).length) { out.push(sentence); continue; }
    // A list inside one sentence ("exclude A, B, and recipients on Custom Mail Servers."): drop only the mail items.
    const end = (sentence.match(/[.;!?]+\s*$/) ?? [''])[0];
    const parts = sentence.slice(0, sentence.length - end.length).split(/(,\s*(?:and|or)\s+|,\s*|\s+(?:and|or)\s+)/i);
    const kept: string[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      if (mailItem(parts[i])) continue;
      if (kept.length) kept.push(parts[i - 1] ?? ', ');
      kept.push(parts[i]);
    }
    const rest = kept.join('').trim();
    if (rest.replace(EXCLUDE_WORDS, '').replace(/\b(recipients?|contacts?|companies|on|using|with|any|all)\b/gi, '').replace(/\W+/g, '')) out.push(rest + end.trim());
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/** The Lead Lists fields (by ID) that exclude these providers: SEG Rule = Exclude Selected + SEG Providers. {} for none. Pure. */
export function segExcludeFields(providers: readonly string[]): Record<string, unknown> {
  const known = SEG_PROVIDERS.filter((p) => providers.includes(p));
  return known.length ? { [LIST_EXCLUSION.ruleId]: LIST_EXCLUSION.ruleValue, [LIST_EXCLUSION.providersId]: known } : {};
}
