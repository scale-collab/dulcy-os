// Who a campaign reaches, from its lead list: the plain filters (industries, locations, size, revenue, technology,
// titles) and the ICP sentence. Used by the "campaign ready for your review" email and the portal's campaign review
// page (Alex 2026-12-04: the client must see the list, the basic filters, the ICP, the copy without spintax and the
// lead sheet before approving). Pure helpers only (no Airtable calls here).
import { val } from '../agents/emailsFields.js';

/** Lead Lists fields (IDs) the audience reads. icp = "ICP Description" (the targeting sentence). */
export const LLF = {
  name: 'fldbg5PAnKyFHc3uy', personas: 'fldle7FymM4BN7iJK', companyJson: 'fldC2hZQ3gSqLmi1y', industryFilters: 'fldOY9huqfW7v6bXT',
  includedIndustries: 'fld1YCXcNy4DgpiLf', countryFilters: 'fldja37uHGyGpZZLB', includedCountries: 'fldHeVveCAwW5BpPx',
  employeeRange: 'fldG2MXz5lccu7KKU', contactJson: 'fld8Y8iYpvUV4FDDX', icp: 'fldcYwP7Dlq4uyC39',
} as const;

const all = (v: unknown): string => (Array.isArray(v) ? v.map((x) => val(x)).filter(Boolean).join(', ') : val(v));

export interface AudienceRow { key: 'industries' | 'companyGeo' | 'contactGeo' | 'size' | 'revenue' | 'technology' | 'titles'; label: string; value: string; set: boolean }

/** The plain filters of one lead list (the automation's audience script, ported). `set` = a real value, not a default. Pure. */
export function audienceRows(ll: Record<string, unknown>): AudienceRow[] {
  const parseJson = (t: string) => { try { const o = JSON.parse(t || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
  const arrayText = (v: unknown) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : '');
  const labelize = (v: unknown) => String(v || '').toLowerCase().split('_').map((p) => (p ? p[0].toUpperCase() + p.slice(1) : '')).join(' ');
  const money = (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v || '');
    if (n >= 1e9) return '$' + (n / 1e9) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3) + 'K';
    return '$' + n;
  };
  const formatRange = (raw: unknown, type: 'employees' | 'revenue') => {
    const parts = Array.isArray(raw) ? raw.map(Number) : String(raw || '').split(',').map((v) => Number(v.trim()));
    if (parts.length !== 2 || parts.some((v) => !Number.isFinite(v))) return '';
    const [min, max] = parts;
    if (type === 'employees') return min.toLocaleString('en-US') + ' to ' + (max >= 10001 ? '10,000+' : max.toLocaleString('en-US')) + ' employees';
    return money(min) + ' to ' + money(max);
  };
  const fieldText = (id: string) => all(ll[id]);
  const company = parseJson(fieldText(LLF.companyJson)) as Record<string, any>;
  const contact = parseJson(fieldText(LLF.contactJson)) as Record<string, any>;
  const industries = arrayText(Array.isArray(company.category) ? company.category.map(labelize) : undefined) || fieldText(LLF.industryFilters) || fieldText(LLF.includedIndustries);
  const states = arrayText(company.state);
  const companyGeo = [arrayText(company.country) || fieldText(LLF.countryFilters) || fieldText(LLF.includedCountries), states ? `(${states} only)` : ''].filter(Boolean).join(' ');
  const contactGeo = [arrayText(contact.person_country), arrayText(contact.person_state)].filter(Boolean).join(', ');
  const size = formatRange(fieldText(LLF.employeeRange), 'employees') || formatRange(company.employee_range, 'employees') || formatRange(company.employees, 'employees');
  const revenue = formatRange(company.revenue_range, 'revenue');
  const technology = arrayText(company.tech_stack);
  const personaText = fieldText(LLF.personas);
  const titles = (personaText.split(/\.\s+(?:Prioritize|Do not|Exclude)/i)[0] || '').trim() || arrayText(contact.titles) || arrayText(contact.job_titles);
  const row = (key: AudienceRow['key'], label: string, v: string, fallback: string): AudienceRow => ({ key, label, value: v || fallback, set: !!v });
  return [
    row('industries', 'Target Industries', industries, 'Not specified'),
    row('companyGeo', 'Company Geography', companyGeo, 'Worldwide'),
    row('contactGeo', 'Contact Geography', contactGeo, 'No separate contact-location restriction'),
    row('size', 'Company Size', size, 'Not specified'),
    row('revenue', 'Revenue Range', revenue, 'Not specified'),
    row('technology', 'Technology', technology, 'Not specified'),
    row('titles', 'Target Titles', titles, 'Not specified'),
  ];
}

/** The email's "Target Audience Breakdown" (markdown, word for word as the automation wrote it). Pure. */
export function audienceBreakdown(ll: Record<string, unknown> | null): string {
  if (!ll) return '## Target Audience Breakdown\n\nLead-list targeting details are not yet linked.';
  return ['## Target Audience Breakdown', '', ...audienceRows(ll).map((r) => `• **${r.label}:** ${r.value}`)].join('\n');
}

/** Spintax → its first option: "{Hi|Hey} {FIRST_NAME}" → "Hi {FIRST_NAME}" (variables without "|" stay). Nested ok. Pure. */
export function despin(text: string): string {
  let s = String(text ?? ''), prev = '';
  while (s !== prev) { prev = s; s = s.replace(/\{([^{}]*\|[^{}]*)\}/g, (_m, inner: string) => inner.split('|')[0]); }
  return s;
}

/**
 * The client-safe "why" of a campaign. The engine's plan text (Campaigns "Why we're running this campaign") is the
 * internal plan: other clients' campaigns and numbers ("Learned from: …"), proof searches, Alex's brief. A client never
 * sees that (Alex 2026-12-04, found on the Marketing Cartel review page). From an engine plan only the
 * "Market opportunity:" paragraph is shown; a hand-written why (no engine section labels) is shown as it is. Pure.
 */
export function clientWhy(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const engine = /^(What we learned|Learned from|Campaign thesis|Who we're going after|Market opportunity|Offer|What success looks like|What we'll test|ICP|Pain|Dream outcome|Proof|Structure|Angles to test|Objections|Who to contact):/m;
  if (!engine.test(s)) return s;
  const m = /^Market opportunity:\s*([\s\S]*?)(?=^\s*[A-Z][A-Za-z' ]{1,40}:|$(?![\s\S]))/m.exec(s);
  return m ? m[1].trim() : '';
}

/** A subject field with Scribe's variant labels ("Variant 1: x Variant 2: y") → "x" or "x / y" (repeats once). Pure. */
export function subjectText(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!/Variant \d+:/i.test(s)) return s;
  return [...new Set(s.split(/\s*Variant \d+:\s*/i).map((x) => x.trim()).filter(Boolean))].join(' / ');
}

/** Industries as a client reads them: sub-industries ("Medspa And Dermatology") first, else categories. Pure. */
export function industriesOf(companyJson: string): { included: string; excluded: string } {
  let o: Record<string, any> = {};
  try { o = JSON.parse(companyJson || '{}') ?? {}; } catch { /* not JSON */ }
  const label = (v: unknown) => String(v ?? '').split('/').pop()!.toLowerCase().split('_').filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join(' ');
  const list = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(label).filter(Boolean))].join(', ') : '');
  return { included: list(o.sub_industry) || list(o.category), excluded: list(o.negate_sub_industry) || list(o.negate_category) };
}
