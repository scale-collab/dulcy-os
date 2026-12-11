// Readable DiscoLike filters (round 7, Alex 2026-11-28: "clean up campaign filters and thesis so it's
// easier to read", "spaced out better"). One row per filter: a plain label and the values as chips,
// e.g. "Industries: Healthcare · E-commerce", "Company size: 11–200 employees". Display only: the saved
// JSON is never changed here (the owner edits it behind "Edit filters (JSON)"). Keys are the ones the
// engine sends to DiscoLike (engine/src/leadlist/filters.ts, stages/filterGenerate.ts and the contact
// search in stages/contactsFind.ts); a key not listed shows as "key: value".
import { useState, type ReactNode } from 'react';
import { cx } from '../../ui';
import { num, slash } from './shared';

export type FilterKind = 'company' | 'contact';
export interface TamInfo { status: string; count: number | null; message: string; checkedAt: string }

type Fmt = 'pretty' | 'code' | 'sub' | 'raw' | 'text' | 'employees' | 'revenue' | 'relevance' | 'yesno' | 'number';
interface Def { label: string; fmt: Fmt; out?: boolean; /** Chips shown before "+N more" (0 = only a count with Show). */ limit?: number; noun?: string }

const COMPANY: Record<string, Def> = {
  category: { label: 'Industries', fmt: 'pretty' },
  sub_industry: { label: 'Sub-industries', fmt: 'sub' },
  employee_range: { label: 'Company size', fmt: 'employees' },
  revenue_range: { label: 'Revenue', fmt: 'revenue' },
  country: { label: 'Countries', fmt: 'code' },
  state: { label: 'States', fmt: 'code' },
  geo: { label: 'Area', fmt: 'raw' },
  business_model: { label: 'Business model', fmt: 'pretty' },
  phrase_match: { label: 'Homepage keywords', fmt: 'raw', limit: 8 },
  exact_match: { label: 'Exact phrases', fmt: 'raw', limit: 8 },
  domain: { label: 'Lookalikes', fmt: 'raw', limit: 0, noun: 'example site' },
  icp_text: { label: 'Lookalike description', fmt: 'text' },
  tech_stack: { label: 'Uses tech', fmt: 'raw', limit: 8 },
  vendor: { label: 'Vendors', fmt: 'raw', limit: 8 },
  social: { label: 'Social profiles', fmt: 'pretty' },
  language: { label: 'Website language', fmt: 'code' },
  start_date: { label: 'Founded from', fmt: 'raw' },
  inclusion_query_id: { label: 'Only from saved lists', fmt: 'raw', limit: 0, noun: 'saved list' },
  relevance: { label: 'Search relevance', fmt: 'relevance' },
  exclude_leadgen: { label: 'Lead-gen and directory sites', fmt: 'yesno' },
  redirect: { label: 'Redirecting websites', fmt: 'yesno' },
  negate_category: { label: 'Excluded industries', fmt: 'pretty', out: true },
  negate_sub_industry: { label: 'Excluded sub-industries', fmt: 'sub', out: true },
  negate_country: { label: 'Excluded countries', fmt: 'code', out: true, limit: 12 },
  negate_state: { label: 'Excluded states', fmt: 'code', out: true, limit: 12 },
  negate_business_model: { label: 'Excluded business models', fmt: 'pretty', out: true },
  negate_phrase_match: { label: 'Excluded keywords', fmt: 'raw', out: true, limit: 8 },
  negate_exact_match: { label: 'Excluded exact phrases', fmt: 'raw', out: true, limit: 8 },
  negate_tech_stack: { label: 'Excluded tech', fmt: 'raw', out: true, limit: 8 },
  negate_vendor: { label: 'Excluded vendors', fmt: 'raw', out: true, limit: 8 },
  negate_social: { label: 'Excluded social profiles', fmt: 'pretty', out: true },
  negate_language: { label: 'Excluded languages', fmt: 'code', out: true },
  exclude_domain: { label: 'Excluded sites', fmt: 'raw', out: true, limit: 0, noun: 'site' },
  exclusion_query_id: { label: 'Excluded saved lists', fmt: 'raw', out: true, limit: 0, noun: 'saved list' },
};
const CONTACT: Record<string, Def> = {
  title: { label: 'Titles', fmt: 'raw', limit: 12 },
  seniority: { label: 'Seniority', fmt: 'pretty' },
  department: { label: 'Departments', fmt: 'pretty' },
  skills: { label: 'Skills', fmt: 'raw', limit: 10 },
  person_country: { label: 'Contact countries', fmt: 'code', limit: 12 },
  person_state: { label: 'Contact states', fmt: 'code', limit: 12 },
  person_city: { label: 'Contact cities', fmt: 'raw', limit: 12 },
  filter_industry: { label: 'Company industries', fmt: 'pretty' },
  filter_country: { label: 'Company countries', fmt: 'code', limit: 12 },
  filter_state: { label: 'Company states', fmt: 'code', limit: 12 },
  employee_range: { label: 'Company size', fmt: 'employees' },
  results_by_company: { label: 'People per company', fmt: 'number' },
  people_per_company: { label: 'People per company', fmt: 'number' },
  has_email: { label: 'Must have an email', fmt: 'yesno' },
  email_validated: { label: 'Validated email only', fmt: 'yesno' },
  has_linkedin: { label: 'Must have LinkedIn', fmt: 'yesno' },
  icp_text: { label: 'Description', fmt: 'text' },
  relevance: { label: 'Search relevance', fmt: 'relevance' },
  negate_title: { label: 'Excluded titles', fmt: 'raw', out: true, limit: 12 },
  negate_seniority: { label: 'Excluded seniority', fmt: 'pretty', out: true },
  negate_department: { label: 'Excluded departments', fmt: 'pretty', out: true },
  negate_person_country: { label: 'Excluded contact countries', fmt: 'code', out: true, limit: 12 },
  negate_person_state: { label: 'Excluded contact states', fmt: 'code', out: true, limit: 12 },
  negate_person_city: { label: 'Excluded contact cities', fmt: 'raw', out: true, limit: 12 },
  negate_filter_industry: { label: 'Excluded company industries', fmt: 'pretty', out: true },
  negate_filter_country: { label: 'Excluded company countries', fmt: 'code', out: true, limit: 12 },
  negate_filter_state: { label: 'Excluded company states', fmt: 'code', out: true, limit: 12 },
};
const RELEVANCE: Record<string, string> = { MAX_RELEVANCE: 'Closest matches first', BALANCED: 'Balanced', MAX_COVERAGE: 'Widest reach' };
const KEEP: Record<string, string> = { B2B: 'B2B', B2C: 'B2C', D2C: 'D2C', DTC: 'DTC', SAAS: 'SaaS', IT: 'IT', AI: 'AI', HVAC: 'HVAC', CRM: 'CRM', ERP: 'ERP', HR: 'HR', PR: 'PR', SEO: 'SEO', VP: 'VP', CEO: 'CEO', CFO: 'CFO', CTO: 'CTO', COO: 'COO', CMO: 'CMO', US: 'US', UK: 'UK', EU: 'EU', SMB: 'SMB', LINKEDIN: 'LinkedIn', C_SUITE: 'C-suite', CSUITE: 'C-suite' };
const SMALL = new Set(['and', 'or', 'of', 'the', 'for', 'to', 'in', '&']);

/** "MARKETING_AND_ADVERTISING" → "Marketing and advertising"; "+HEALTHCARE" → "Healthcare (required)"; text already in mixed case is kept. Pure. */
export function prettyValue(v: string): string {
  const req = v.startsWith('+');
  const raw = req ? v.slice(1) : v;
  if (KEEP[raw.toUpperCase()]) return KEEP[raw.toUpperCase()] + (req ? ' (required)' : '');
  const out = /[a-z]/.test(raw) && /[A-Z]/.test(raw) ? raw : raw.replace(/_/g, ' ').split(/\s+/).filter(Boolean).map((w, i) => {
    const u = w.toUpperCase();
    if (KEEP[u]) return KEEP[u];
    const l = w.toLowerCase();
    if (i > 0 && SMALL.has(l)) return l;
    return i === 0 ? l.charAt(0).toUpperCase() + l.slice(1) : l;
  }).join(' ');
  return out + (req ? ' (required)' : '');
}
/** "CONSTRUCTION/ROOFING" → "Roofing". */
const subValue = (v: string) => prettyValue(v.includes('/') ? v.slice(v.lastIndexOf('/') + 1) : v);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number) : String(v ?? '').match(/\d[\d_]*(?:\.\d+)?/g)?.map((x) => Number(x.replace(/_/g, ''))) ?? []).filter((x) => Number.isFinite(x));
/** 1500000 → "$1.5M". */
function money(x: number): string {
  const r = (n: number) => String(Math.round(n * 10) / 10);
  if (x >= 1e9) return `$${r(x / 1e9)}B`;
  if (x >= 1e6) return `$${r(x / 1e6)}M`;
  if (x >= 1e3) return `$${r(x / 1e3)}K`;
  return `$${num(x)}`;
}
/** "11,200" → "11–200 employees"; an open top (10,001+ = DiscoLike's largest) → "11+ employees". Pure. */
export function employeesText(v: unknown): string {
  const [lo, hi] = nums(v);
  if (lo === undefined) return String(v);
  if (hi === undefined || hi >= 10_001) return `${num(lo)}+ employees`;
  return `${num(lo)} to ${num(hi)} employees`;
}
/** "1000000,50000000" → "$1M–$50M"; over $1B at the top = open. Pure. */
export function revenueText(v: unknown): string {
  const [lo, hi] = nums(v);
  if (lo === undefined) return String(v);
  if (hi === undefined || hi > 1e9) return `${money(lo)}+`;
  return `${money(lo)} to ${money(hi)}`;
}
const yes = (v: unknown) => [true, 1, 'true', '1', 'yes'].includes(v as never);
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [v]).map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x ?? '')).trim()).filter(Boolean);
const empty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

export interface FilterRow { key: string; label: string; out: boolean; chips: string[]; text?: string; limit?: number; noun?: string }

/** The saved filters as readable rows (kept keys first, excluded ones after, unknown keys last). Pure. */
export function filterRows(f: Record<string, unknown>, kind: FilterKind): FilterRow[] {
  const defs = kind === 'company' ? COMPANY : CONTACT;
  const rows: FilterRow[] = [];
  const paired: FilterRow[] = [];
  const order = Object.keys(defs);
  const keys = Object.keys(f).filter((k) => !empty(f[k]));
  const seen = new Set<string>();
  // Paired settings shown as one row.
  const pair = (lo: string, hi: string, label: string) => {
    if (!keys.includes(lo) && !keys.includes(hi)) return;
    seen.add(lo); seen.add(hi);
    const a = keys.includes(lo) ? String(f[lo]) : 'any', b = keys.includes(hi) ? String(f[hi]) : 'any';
    paired.push({ key: lo, label, out: false, chips: [`${a}–${b}`] });
  };
  if (kind === 'company') {
    pair('min_digital_footprint', 'max_digital_footprint', 'Web footprint score');
    pair('min_score', 'max_score', 'Match score');
    if (keys.includes('lat') || keys.includes('lon') || keys.includes('radius')) {
      ['lat', 'lon', 'radius'].forEach((k) => seen.add(k));
      paired.push({ key: 'lat', label: 'Near', out: false, chips: [`${f.lat ?? '?'}, ${f.lon ?? '?'}${keys.includes('radius') ? ` (radius ${f.radius})` : ''}`] });
    }
    if (keys.includes('bbox')) { seen.add('bbox'); paired.push({ key: 'bbox', label: 'Map area', out: false, chips: [listOf(f.bbox).join(', ')] }); }
  }
  for (const k of [...keys].sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b)))) {
    if (seen.has(k)) continue;
    if (kind === 'contact' && k === 'people_per_company' && keys.includes('results_by_company')) continue;
    const d = defs[k]; const v = f[k];
    if (!d) { rows.push({ key: k, label: k, out: /^negate_|^exclude/.test(k), chips: [], text: typeof v === 'object' ? JSON.stringify(v) : String(v) }); continue; }
    const base = { key: k, label: d.label, out: !!d.out, limit: d.limit, noun: d.noun };
    switch (d.fmt) {
      case 'text': rows.push({ ...base, chips: [], text: String(v) }); break;
      case 'employees': rows.push({ ...base, chips: [employeesText(v)] }); break;
      case 'revenue': rows.push({ ...base, chips: [revenueText(v)] }); break;
      case 'relevance': rows.push({ ...base, chips: [RELEVANCE[String(v)] ?? prettyValue(String(v))] }); break;
      case 'number': rows.push({ ...base, chips: [String(v)] }); break;
      case 'yesno': rows.push({ ...base, chips: [k === 'exclude_leadgen' ? (yes(v) ? 'Left out' : 'Allowed') : yes(v) ? 'Yes' : 'No'] }); break;
      default: {
        const items = [...new Set(listOf(v))];
        rows.push({ ...base, chips: items.map((x) => (d.fmt === 'pretty' ? prettyValue(x) : d.fmt === 'sub' ? subValue(x) : d.fmt === 'code' ? x.toUpperCase() : x)) });
      }
    }
  }
  // The paired settings (footprint, score, map area) after the plain kept ones.
  const firstOut = rows.findIndex((r) => r.out || !(r.key in defs));
  rows.splice(firstOut < 0 ? rows.length : firstOut, 0, ...paired);
  // Kept first, excluded after; unknown keys (label = the key) at the very end.
  const known = (r: FilterRow) => (r.key in defs || ['min_digital_footprint', 'min_score', 'lat', 'bbox'].includes(r.key) ? 0 : 1);
  return rows.map((r, i) => ({ r, i })).sort((a, b) => known(a.r) - known(b.r) || Number(a.r.out) - Number(b.r.out) || a.i - b.i).map((x) => x.r);
}

/** Parse the saved JSON: the object, null when blank, or 'bad' when it is not a JSON object. Pure. */
export function parseFilters(raw: string | null | undefined): Record<string, unknown> | null | 'bad' {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  try { const x = JSON.parse(t); return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : 'bad'; } catch { return 'bad'; }
}

function Chip({ children, out }: { children: ReactNode; out?: boolean }) {
  return <span className={cx('inline-flex max-w-full items-center break-words rounded-full border px-3 py-1 text-[13px] leading-5', out ? 'border-bad/25 bg-bad-soft text-bad' : 'border-line bg-sunken text-fg')}>{children}</span>;
}

function Values({ r }: { r: FilterRow }) {
  const [open, setOpen] = useState(false);
  if (r.text !== undefined) return <p className="break-words text-[15px] leading-[1.6] text-fg-2">{r.text}</p>;
  const limit = r.limit ?? 99;
  const more = r.chips.length > limit && r.chips.length > 1;
  const shown = more && !open ? r.chips.slice(0, limit) : r.chips;
  const toggle = <button onClick={() => setOpen(!open)} className="inline-flex min-h-8 items-center rounded-full px-2 text-[13px] font-semibold text-accent-ink hover:underline">{open ? 'Show less' : limit === 0 ? 'Show' : `+${r.chips.length - limit} more`}</button>;
  if (limit === 0 && more && !open) {
    return <div className="flex flex-wrap items-center gap-2 text-[15px] leading-[1.6] text-fg-2"><span><strong className="tabular font-semibold text-fg">{num(r.chips.length)}</strong> {r.noun ?? 'item'}{r.chips.length === 1 ? '' : 's'}</span>{toggle}</div>;
  }
  return <div className="flex flex-wrap items-center gap-2">{shown.map((c, i) => <Chip key={`${c}-${i}`} out={r.out}>{c}</Chip>)}{more && toggle}</div>;
}

function TamLine({ tam }: { tam: TamInfo | null }) {
  const body = !tam ? <span className="text-muted">not checked yet (press Check TAM; the count is free)</span>
    : tam.status === 'complete' && tam.count !== null ? <><strong className="tabular font-semibold text-fg">{num(tam.count)} companies</strong> <span className="text-muted">(free count{tam.checkedAt ? `, ${slash(tam.checkedAt)}` : ''})</span></>
      : tam.status === 'requested' ? <span className="text-muted">counting…</span>
        : <span className="text-warn">{tam.message || tam.status || 'unknown'}</span>;
  return <div className="mb-4 rounded-xl bg-accent-soft px-4 py-3 text-[15px] leading-[1.6] text-fg-2"><span className="font-semibold text-fg">Market size:</span> {body}</div>;
}

/**
 * The filters as rows. `tam` (undefined = no market-size line) goes on top. `none` is shown when nothing
 * is saved yet.
 */
export function FilterView({ json, kind, tam, none }: { json: string | null | undefined; kind: FilterKind; tam?: TamInfo | null; none?: ReactNode }) {
  const f = parseFilters(json);
  const rows = f && f !== 'bad' ? filterRows(f, kind) : [];
  return (
    <div className="min-w-0">
      {tam !== undefined && <TamLine tam={tam} />}
      {f === 'bad' ? (
        <div className="rounded-xl bg-warn-soft px-4 py-3 text-sm text-warn">The saved filters are not valid JSON, so they cannot be shown as rows. Open the JSON below to fix them.</div>
      ) : !rows.length ? (
        <div className="text-[15px] leading-[1.6] text-muted">{none ?? 'Not generated yet'}</div>
      ) : (
        <dl className="divide-y divide-line">
          {rows.map((r) => (
            <div key={r.key} className="py-3.5 first:pt-0 last:pb-0 sm:grid sm:grid-cols-[176px_minmax(0,1fr)] sm:items-baseline sm:gap-x-5">
              <dt className={cx('break-words text-sm font-semibold leading-[1.6]', r.out ? 'text-bad' : 'text-fg')}>{r.label}</dt>
              <dd className="mt-2 min-w-0 sm:mt-0"><Values r={r} /></dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** The raw JSON editor behind a toggle ("Edit filters (JSON)" for the owner, "Show filters (JSON)" otherwise). */
export function JsonToggle({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-1 text-sm font-semibold text-accent-ink hover:underline">
        <span aria-hidden="true" className={cx('inline-block transition-transform', open && 'rotate-90')}>›</span>{open ? label.replace(/^(Edit|Show)\b/, 'Hide') : label}
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  );
}
