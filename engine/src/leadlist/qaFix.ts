// Automated QA's small fixes (2026-11-30, live: Dulcy manufacturers test, 1 of 2,104 rows with no Company).
// When structural QA fails ONLY on a few per-row required values, the engine fixes those rows instead of failing
// the whole list:
//   - a missing / placeholder Company is looked up from real data only: the same sheet (another row, Contacts,
//     Engine Companies, the engine's saved companies) first, then the company's own website (og:site_name, else a
//     cleaned <title>). Never made up from the domain letters (Alex 2026-11-30: "you either could just look it up
//     or go find the domain… I wouldn't cut that contact out just because there's no company name");
//   - a row still broken (no name found; missing First Name; bad email) is set aside: out of Final Direct /
//     Final Generic, into "Contacts (Cut)" with Cut Reasons "QA: …". At most max(5, QA_AUTO_CUT_MAX_PCT % of rows).
// Pure helpers here; the stage (stages/automatedQa.ts) reads and writes the sheet.

/** What this module uses from the outside world; tests swap it (no live calls in tests). */
export const siteRuntime = {
  fetch: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch,
};

const text = (v: unknown) => String(v ?? '').trim();
/** The legacy QA's column key: "Company Name" → "companyname". */
export const normKey = (v: unknown) => String(v ?? '').replace(/^﻿/, '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const SENTINEL = /^(?:-|n\/?a|na|none|none found|not found|could not find|unable to find|not available|unavailable|null|undefined|unknown|no result|no results|no match|no matches)$/i;
/** A usable value by the legacy QA's rule (not empty, not a placeholder, no {VARIABLE} / JSON left in it). */
export function usableValue(v: unknown): boolean {
  const t = text(v);
  if (!t || SENTINEL.test(t) || SENTINEL.test(t.replace(/[._-]+/g, ' ').replace(/\s+/g, ' '))) return false;
  if (/^\s*[{[]/.test(t) && /[}\]]\s*$/.test(t)) return false;
  return !/\{\{[\s\S]*?\}\}|\$\{[^}]*\}|(?<!\{)\{[A-Za-z][A-Za-z0-9_]*\}(?!\})/.test(t);
}

export const COMPANY_FLAG = 'Invalid required value: Company';
const COMPANY_KEYS = new Set(['company', 'companyname']);
const DOMAIN_KEYS = ['domain', 'companydomain', 'website', 'companywebsite'];
/** The per-row problems the engine may fix or set aside. Anything else (duplicates, verification, conflicting
 *  aliases, configuration) fails QA exactly as before. */
const FIXABLE = /^(?:Invalid required value: .+|Missing required column: .+|Invalid Email format)$/;

/** One row the QA flagged, as the QA Review tab lists it (cells keyed like the legacy QA: normKey of the header). */
export interface FlaggedRow { tab: string; email: string; flags: string[]; cells: Record<string, string> }
/** A Company found for a flagged row, and where. */
export interface Fill { row: FlaggedRow; domain: string; name: string; source: 'sheet' | 'website' }
/** A row set aside, with its Cut Reasons. */
export interface Cut { row: FlaggedRow; reason: string }

/** The flagged rows from the legacy analysis's qaValues (header row ends "QA Flags", "QA Baseline (system)"). */
export function flaggedRows(qaValues: unknown[][]): FlaggedRow[] | null {
  const h = qaValues.findIndex((r) => Array.isArray(r) && r.length >= 2 && r[r.length - 2] === 'QA Flags' && r[r.length - 1] === 'QA Baseline (system)');
  if (h < 0) return null;
  const out: FlaggedRow[] = [];
  for (const r of qaValues.slice(h + 1)) {
    let b: { tab?: string; email?: string; cells?: Record<string, unknown> };
    try { b = JSON.parse(String(r[r.length - 1])); } catch { return null; }
    if (!b?.cells || typeof b.cells !== 'object' || !['Final Direct', 'Final Generic'].includes(String(b.tab))) return null;
    const cells: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.cells)) cells[normKey(k)] = text(v);
    out.push({ tab: String(b.tab), email: text(b.email).toLowerCase(), flags: String(r[r.length - 2] ?? '').split('; ').map(text).filter(Boolean), cells });
  }
  return out;
}

/** The analysis fields this module reads. */
export interface QaVerdict {
  structuralPass?: boolean; deliveryPass?: boolean; duplicatePass?: boolean; duplicateCount?: number; rowCount?: number; rejectedRows?: number;
  configurationIssues?: string[]; enrichmentSkipped?: boolean; qaQuarantine?: unknown; qaValues?: unknown[][];
}

/** The most rows the engine sets aside: max(5, pct % of the rows). Pure. */
export const cutLimit = (rows: number, pct: number) => Math.max(5, Math.floor((rows * Math.max(0, pct)) / 100));

/**
 * Whether a failed QA may be fixed by the engine, and which rows. Only when: no configuration issue, every row
 * Verification Good, no duplicate emails, no QA Quarantine / skipped-enrichment source, and every flagged row's
 * problems are per-row required values / missing columns / bad email format. Pure.
 */
export function planQaFix(q: QaVerdict): { ok: true; rows: FlaggedRow[] } | { ok: false; why: string } {
  if (q.structuralPass) return { ok: false, why: 'QA passed' };
  if ((q.configurationIssues ?? []).length) return { ok: false, why: 'configuration issue' };
  if (q.deliveryPass !== true) return { ok: false, why: 'Verification Status not Good' };
  if (q.duplicatePass === false || Number(q.duplicateCount ?? 0) > 0) return { ok: false, why: 'duplicate emails' };
  if (q.enrichmentSkipped || q.qaQuarantine) return { ok: false, why: 'not a Final Direct / Final Generic source' };
  const rows = flaggedRows(q.qaValues ?? []);
  if (!rows || !rows.length || rows.length !== Number(q.rejectedRows ?? -1)) return { ok: false, why: 'flagged rows not readable' };
  if (rows.some((r) => !r.flags.length || r.flags.some((f) => !FIXABLE.test(f)))) return { ok: false, why: 'a flagged row has another problem' };
  if (rows.length >= Number(q.rowCount ?? 0)) return { ok: false, why: 'every row is flagged' };
  return { ok: true, rows };
}

/** A row whose only problem is its Company (a name lookup can fix it). */
export const companyOnly = (r: FlaggedRow) => r.flags.length === 1 && r.flags[0] === COMPANY_FLAG;

/** "www.Acme.com/about" → "acme.com"; '' when it is not a plain public host name. Pure. */
export function cleanDomain(v: unknown): string {
  const d = text(v).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0].replace(/\.$/, '');
  if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return '';
  return d;
}
const PERSONAL = /^(?:gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|aol|aim|icloud|me|mac|comcast|verizon|att|sbcglobal|bellsouth|charter|spectrum|cox|earthlink|frontier|windstream|centurylink|q|protonmail|proton|mail|gmx|zoho|fastmail|hushmail|juno|netzero|optonline|roadrunner|twc)\.[a-z.]+$/;
/** The company domain of a row: its Domain / Website column, else its email's domain (never a personal mailbox). Pure. */
export function rowDomain(cells: Record<string, string>): string {
  for (const k of DOMAIN_KEYS) { const d = cleanDomain(cells[k]); if (d) return d; }
  const fromEmail = cleanDomain((cells.email ?? cells.emailaddress ?? '').split('@')[1]);
  return fromEmail && !PERSONAL.test(fromEmail) ? fromEmail : '';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', reg: '', trade: '', copy: '' };
const decode = (s: string) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
  .replace(/[®™©]/g, '').replace(/\s+/g, ' ').trim();
const NOT_A_NAME = /\b(?:404|403|500|502|503|not found|page not found|access denied|forbidden|just a moment|attention required|error|index of|for sale|domain|parked|coming soon|under construction|maintenance|suspended|disabled|default page|welcome to nginx|apache|it works|log ?in|sign ?in|untitled|wordpress|godaddy|squarespace|wix|shopify|cloudflare|captcha|robot)\b/i;
const FILLER = /^(?:home(?: ?page)?|welcome|main|index|official (?:web)?site|website)$/i;
/** A cleaned page name: "Home | O&amp;M Company" → "O&M Company", "Welcome to Acme - Pumps" → "Acme"; '' if it is no name. Pure. */
export function cleanSiteName(raw: string): string {
  const parts = decode(raw).split(/\s+[|•·–—-]\s+|\s+::\s+|\s*\|\s*/).map((s) => s.replace(/^(?:welcome to|home of|home -)\s+/i, '').replace(/^home\s*[:\-–]\s*/i, '').trim()).filter(Boolean);
  const name = parts.find((p) => !FILLER.test(p)) ?? '';
  // A bare domain ("oandmcompany.com") is not a name: never turned into one.
  if (!name || name.length < 2 || name.length > 80 || NOT_A_NAME.test(name) || !/[a-z]/i.test(name) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(name) || !usableValue(name)) return '';
  return name;
}
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(1).find((x) => x !== undefined) ?? '';
/** The company name a home page states: og:site_name, else its cleaned <title>; '' when neither is a name. Pure. */
export function companyFromHtml(html: string): string {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (/^og:site_name$/i.test(attr(tag, 'property') || attr(tag, 'name'))) { const n = cleanSiteName(attr(tag, 'content')); if (n) return n; }
  }
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return t ? cleanSiteName(t) : '';
}

/** Read https://<domain> (no JavaScript, short timeout, first 512 KB) and return the name it states, or ''. Never
 *  follows the site to another domain (a parked / for-sale redirect). Never throws. */
export async function companyFromWebsite(domain: string, timeoutMs = 8000): Promise<string> {
  const d = cleanDomain(domain);
  if (!d) return '';
  try {
    const res = await siteRuntime.fetch(`https://${d}/`, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Mozilla/5.0 (compatible; lead-qa/1.0)', accept: 'text/html' } });
    if (!res.ok) return '';
    const host = cleanDomain(res.url ? new URL(res.url).hostname : d) || d;
    if (host !== d && !host.endsWith(`.${d}`) && !d.endsWith(`.${host}`)) return '';
    if (!/html/i.test(res.headers.get('content-type') ?? 'text/html')) return '';
    let html = '';
    const reader = res.body?.getReader();
    if (!reader) html = (await res.text()).slice(0, 512_000);
    else {
      const dec = new TextDecoder();
      while (html.length < 512_000) { const { done, value } = await reader.read(); if (done) break; html += dec.decode(value, { stream: true }); }
      await reader.cancel().catch(() => undefined);
    }
    return companyFromHtml(html);
  } catch { return ''; }
}

/** Whether a sheet row is the flagged row (every column of its tab equal to the QA's copy; `ignore` = keys not compared). Pure. */
export function rowMatches(headers: unknown[], row: unknown[], cells: Record<string, string>, ignore: Set<string> = new Set()): boolean {
  if (!row.some((v) => text(v))) return false;
  for (let c = 0; c < headers.length; c++) {
    const k = normKey(headers[c]);
    if (!k || ignore.has(k)) continue;
    if (text(row[c]) !== text(cells[k])) return false;
  }
  return true;
}
export const IGNORE_COMPANY = COMPANY_KEYS;
/** The column of a tab's Company (first "Company" / "Company Name"); -1 if none. Pure. */
export const companyColumn = (headers: unknown[]) => headers.findIndex((h) => COMPANY_KEYS.has(normKey(h)));

/** "QA: missing Company, not found on the website" / "QA: missing First Name, invalid email". Pure. */
export function cutReason(flags: string[], lookedUp: boolean): string {
  const parts = flags.map((f) => {
    if (f === 'Invalid Email format') return 'invalid email';
    const v = f.match(/^Invalid required value: (.+)$/); if (v) return `missing ${v[1]}${v[1] === 'Company' && lookedUp ? ', not found on the website' : ''}`;
    const c = f.match(/^Missing required column: (.+)$/); if (c) return `no ${c[1]} column`;
    return f;
  });
  return `QA: ${parts.join(', ')}`;
}

const n = (x: number) => x.toLocaleString('en-US');
/** "QA passed after filling 1 missing company name from its website (oandmcompany.com → O&M Company) and setting
 *  aside 1 row (missing First Name) → Contacts (Cut). 2,103 rows." Pure. */
export function fixLine(fills: Fill[], cuts: Cut[], rows: number, passed = true): string {
  const parts: string[] = [];
  if (fills.length) {
    const web = fills.filter((f) => f.source === 'website').length, sheet = fills.length - web;
    const from = web && sheet ? 'the list\'s own data and the company websites' : web ? (web === 1 ? 'its website' : 'their websites') : 'the list\'s own data';
    const shown = fills.slice(0, 3).map((f) => `${f.domain} → ${f.name}`).join('; ') + (fills.length > 3 ? `; +${fills.length - 3} more` : '');
    parts.push(`filling ${n(fills.length)} missing company name${fills.length === 1 ? '' : 's'} from ${from} (${shown})`);
  }
  if (cuts.length) {
    const by = new Map<string, number>();
    for (const c of cuts) { const r = c.reason.replace(/^QA: /, ''); by.set(r, (by.get(r) ?? 0) + 1); }
    const why = [...by].map(([r, k]) => (by.size === 1 ? r : `${k} ${r}`)).join('; ');
    parts.push(`setting aside ${n(cuts.length)} row${cuts.length === 1 ? '' : 's'} (${why}) → Contacts (Cut)`);
  }
  return `QA ${passed ? 'passed' : 'would pass'} after ${parts.join(' and ')}. ${n(rows)} rows.`;
}
