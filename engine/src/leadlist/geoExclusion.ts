// Geography the ICP sentence EXCLUDES must never become an include filter.
// 2026-12-05: MJJ "excl. FL/GA" ("headquartered outside Florida and Georgia") was generated as
// state: [FL, GA] (only those states) instead of negate_state: [FL, GA]. This guard moves any
// state the sentence names after "outside / excluding / excl. / except / not in / other than"
// from `state` to `negate_state`. Deterministic, no AI call.

const STATES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC',
};
const CODES = new Set(Object.values(STATES));
const EXCL = /\b(?:outside(?:\s+of)?|excluding|excludes?|excl\.?|except(?:\s+for)?|not\s+(?:in|based\s+in|located\s+in|headquartered\s+in)|other\s+than)\s+((?:[A-Za-z.]+(?:\s*(?:,|\/|&|\band\b|\bor\b|\bnor\b)\s*|\s+|$)){1,12})/gi;

/** State codes the sentence explicitly excludes (e.g. "outside Florida and Georgia" → FL, GA). */
export function excludedStates(sentence: string): string[] {
  const out = new Set<string>();
  for (const m of sentence.matchAll(EXCL)) {
    // Read the words after the trigger until something that is not a state, a code or a joiner.
    const words = m[1].replace(/[(),/&]/g, ' ').split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const w = words[i].replace(/\.$/, '');
      if (/^(and|or|nor)$/.test(w)) continue;
      const two = `${w} ${words[i + 1] ?? ''}`.toLowerCase().replace(/\.$/, '');
      const three = `${two} ${words[i + 2] ?? ''}`.toLowerCase().replace(/\.$/, '');
      if (STATES[three]) { out.add(STATES[three]); i += 2; continue; }
      if (STATES[two]) { out.add(STATES[two]); i += 1; continue; }
      if (STATES[w.toLowerCase()]) { out.add(STATES[w.toLowerCase()]); continue; }
      if (w.length === 2 && w === w.toUpperCase() && CODES.has(w)) { out.add(w); continue; }
      break;
    }
  }
  return [...out];
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : String(v).split(',').map((s) => s.trim()).filter(Boolean));

/** Move excluded states out of `state` into `negate_state`. Returns the fixed filters and what changed. */
export function withGeoExclusions(filters: Record<string, unknown>, sentence = ''): { filters: Record<string, unknown>; changed: string[] } {
  const ex = excludedStates(sentence);
  if (!ex.length) return { filters, changed: [] };
  const f = { ...filters };
  const inc = list(f.state).map((s) => s.toUpperCase());
  const moved = inc.filter((s) => ex.includes(s));
  const neg = new Set(list(f.negate_state).map((s) => s.toUpperCase()));
  const before = neg.size;
  for (const s of ex) neg.add(s);
  const keep = inc.filter((s) => !ex.includes(s));
  if (!moved.length && neg.size === before) return { filters, changed: [] };
  if (keep.length) f.state = keep; else delete f.state;
  f.negate_state = [...neg];
  return { filters: f, changed: [`state ${moved.join(', ') || 'none'} → negate_state ${[...neg].join(', ')} (the sentence excludes them)`] };
}
