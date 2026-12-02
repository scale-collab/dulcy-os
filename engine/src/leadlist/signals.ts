// Scout checks the targeting is real (Alex, 2026-11-30: a brief like "active Meta ads" must be verified, not assumed).
// The signals a brief or plan names are read from its words; each checkable one is verified with DiscoLike's tech stack:
//   1. the saved company filters already require it (tech_stack has the vendor domain): every company has it;
//   2. else DiscoLike's FREE count of the filters with and without the vendor domain (the Check TAM step): its share of
//      the matching market;
//   3. at approval 2, the list's own companies when their stored DiscoLike data carries a tech stack: its share of the
//      usable companies ("found on 92%").
// A signal with no tech-stack check (e.g. "1,000+ reviews") is "not checked"; a check that could not run is UNKNOWN.
// Never assumed, never paid: counts are free and the stored data is already ours.

export interface SignalSpec {
  key: string;
  /** What the card calls it ("Meta pixel"). */
  label: string;
  /** Vendor domains in DiscoLike's tech_stack that prove it; empty = no tech-stack check exists for it. */
  domains: string[];
}
export interface SignalResult {
  key: string; label: string;
  /** required = the filters demand it; found = measured share; not_checked = no check exists; unknown = could not check. */
  status: 'required' | 'found' | 'not_checked' | 'unknown';
  /** Percent 0-100 (found). */
  pct?: number | null;
  /** What the share is of: "usable companies" (the list itself) or "the matching market" (the free count). */
  of?: 'list' | 'market';
  /** Why it is UNKNOWN, in a few words. */
  why?: string;
}

/** The signals Scout knows how to check, and the words that name them. */
export const TECH_SIGNALS: { spec: SignalSpec; re: RegExp }[] = [
  { spec: { key: 'meta_pixel', label: 'Meta pixel', domains: ['facebook.com', 'connect.facebook.net'] }, re: /\b(?:meta|facebook|fb|instagram)\b[^.\n]{0,25}\b(?:ads?|advertis\w*|pixel|campaigns?)\b|\bpaid social\b/i },
  { spec: { key: 'google_ads', label: 'Google Ads tag', domains: ['googleadservices.com', 'googleads.g.doubleclick.net'] }, re: /\b(?:google|adwords)\b[^.\n]{0,15}\b(?:ads?|advertis\w*|ppc)\b|\bppc\b/i },
  { spec: { key: 'shopify', label: 'Shopify', domains: ['shopify.com', 'cdn.shopify.com'] }, re: /\bshopify\b/i },
  { spec: { key: 'tiktok_pixel', label: 'TikTok pixel', domains: ['analytics.tiktok.com'] }, re: /\btik ?tok\b[^.\n]{0,25}\b(?:ads?|pixel|advertis\w*)\b/i },
];
/** "1,000+ reviews", "500 reviews": named in a brief, but no tech-stack check exists for it. */
export const REVIEWS = /\b(\d[\d,.]*\s*\+?|hundreds of|thousands of)\s*(?:google |amazon |trustpilot )?reviews\b/i;

/** The signals named in a brief / plan text, in table order (reviews last, unchecked). Pure. */
export function signalsFromText(text: string): SignalSpec[] {
  const t = String(text ?? '');
  const out = TECH_SIGNALS.filter((x) => x.re.test(t)).map((x) => x.spec);
  const r = REVIEWS.exec(t);
  if (r) out.push({ key: 'reviews', label: `${r[1].trim().replace(/\s+/g, ' ')} reviews`.replace(/^(\d[\d,.]*)\s*\+/, '$1+'), domains: [] });
  return out;
}

const lower = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
/** The saved filters already require this signal (their tech_stack holds one of its vendor domains). Pure. */
export function filtersRequire(filters: Record<string, unknown> | null | undefined, s: SignalSpec): boolean {
  if (!filters || !s.domains.length) return false;
  const have = lower(filters.tech_stack).map((x) => x.replace(/^\+/, ""));
  return s.domains.some((d) => have.includes(d));
}

/** The tech stack a stored DiscoLike company carries, as lower-case vendor domains (none = []). Pure. */
export function techOf(data: Record<string, unknown> | null | undefined): string[] | null {
  if (!data) return null;
  for (const k of ['tech_stack', 'technologies', 'techs', 'vendors', 'technology']) {
    const v = data[k];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) return v.map((x) => String(typeof x === 'object' && x ? ((x as Record<string, unknown>).domain ?? (x as Record<string, unknown>).name ?? '') : x).trim().toLowerCase()).filter(Boolean);
    return lower(v);
  }
  return null;
}
/** Share (0-100) of companies whose stored tech stack has the signal; null when none of them carries a tech stack. Pure. */
export function listShare(companies: Record<string, unknown>[], s: SignalSpec): number | null {
  const withTech = companies.map(techOf).filter((t): t is string[] => t !== null);
  if (!withTech.length || !s.domains.length) return null;
  const hit = withTech.filter((t) => t.some((d) => s.domains.some((x) => d === x || d.endsWith(`.${x}`)))).length;
  return Math.round((hit / withTech.length) * 100);
}

/** "Meta pixel: found on 92% · 1,000+ reviews: not checked" (one line; '' with no signals). Pure. */
export function signalsLine(rs: SignalResult[] | null | undefined): string {
  if (!rs?.length) return '';
  const one = (r: SignalResult) => {
    if (r.status === 'required') return `${r.label}: required by the filters (every company)`;
    if (r.status === 'found') return `${r.label}: found on ${r.pct ?? 0}%${r.of === 'market' ? ' of the matching market' : ''}`;
    if (r.status === 'not_checked') return `${r.label}: not checked (no data source for it)`;
    return `${r.label}: UNKNOWN${r.why ? ` (${r.why})` : ''}`;
  };
  return `Signals checked: ${rs.map(one).join(' · ')}`;
}

/**
 * The signal results for a card: the list's own companies win (their stored tech stack), then what Check TAM found
 * (filters / the free count), else UNKNOWN for a checkable signal and "not checked" for one with no check. Pure.
 */
export function mergeSignals(specs: SignalSpec[], tam: SignalResult[] | null | undefined, companies: Record<string, unknown>[] = []): SignalResult[] {
  return specs.map((s) => {
    if (!s.domains.length) return { key: s.key, label: s.label, status: 'not_checked' as const };
    const fromTam = tam?.find((x) => x.key === s.key);
    if (fromTam?.status === 'required') return fromTam;
    const own = listShare(companies, s);
    if (own !== null) return { key: s.key, label: s.label, status: 'found' as const, pct: own, of: 'list' as const };
    if (fromTam && fromTam.status !== 'not_checked') return fromTam;
    return { key: s.key, label: s.label, status: 'unknown' as const, why: 'no tech stack data from DiscoLike yet' };
  });
}

/**
 * Check TAM's part (stages/tamCheck.ts): each checkable signal against the saved filters, then the free count with the
 * vendor domains added. `count` = DiscoLike's free count (null when it cannot count). Never throws for one signal.
 */
export async function checkSignals(specs: SignalSpec[], filters: Record<string, unknown> | null, total: number | null, count: (f: Record<string, unknown>) => Promise<number | null>): Promise<SignalResult[]> {
  const out: SignalResult[] = [];
  for (const s of specs) {
    if (!s.domains.length) { out.push({ key: s.key, label: s.label, status: 'not_checked' }); continue; }
    if (filtersRequire(filters, s)) { out.push({ key: s.key, label: s.label, status: 'required' }); continue; }
    if (!filters || !(total && total > 0)) { out.push({ key: s.key, label: s.label, status: 'unknown', why: 'the market could not be counted' }); continue; }
    // "+<domain>" = required, plain values = any of (checked live 2026-12-02 with the free count), so with a tech_stack
    // already in the filters the share is those filters with this vendor required on top.
    const have = lower(filters.tech_stack);
    try {
      const n = await count({ ...filters, tech_stack: have.length ? [...have, `+${s.domains[0]}`] : [s.domains[0]] });
      out.push(n === null ? { key: s.key, label: s.label, status: 'unknown', why: 'DiscoLike could not count it' }
        : { key: s.key, label: s.label, status: 'found', pct: Math.min(100, Math.round((n / total) * 100)), of: 'market' });
    } catch (e) { out.push({ key: s.key, label: s.label, status: 'unknown', why: `count failed: ${String((e as Error).message ?? e).slice(0, 60)}` }); }
  }
  return out;
}
