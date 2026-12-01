// The lead page's extra details (Alex 2026-12-01: "under the lead's name show job title, phone and company address").
// Where they live (checked 2026-12-01):
//   - Emails table: Phone Number (fld8K4zasLt6aaRfB) only. It has no job title and no address field.
//   - EmailBison's lead (read with the workspace's OWN key, GET /api/leads/<email>): `title` (job title) and the list's
//     custom variables, e.g. phone, linkedin, and on some lists city / state / address / location.
// Custom variables are also used for copy (one live lead had "city" = "I noticed you guys do roofing work"), so a value
// is only taken as an address part when it looks like one (short, no sentence words). Unknown or doubtful = hidden.
// One EmailBison read per lead page, cached 10 minutes per workspace + email, never longer than 4 seconds; a failure
// just hides the extras. Only the lead's own workspace (the row's, already checked to be the session client's) is read.

export interface LeadExtras { title: string; phone: string; address: string }
export const NO_EXTRAS: LeadExtras = { title: '', phone: '', address: '' };

const norm = (k: unknown) => String(k ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = (x: unknown) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '').replace(/\s+/g, ' ').trim();
/** Not copy text: short, few words, no sentence words or marks. Pure. */
function plausible(v: string, maxLen: number, maxWords: number): boolean {
  if (!v || v.length > maxLen || v.split(' ').length > maxWords) return false;
  if (/[?!{}<>]|https?:\/\//i.test(v)) return false;
  return !/\b(i|you|your|you're|we|our|noticed|saw|guys|hey|hi|love|great|thanks)\b/i.test(v);
}
/** A phone number as written, when it is one (7 to 15 digits, phone characters only). Pure. */
export function phoneOf(v: unknown): string {
  const s = clean(v);
  const digits = s.replace(/\D/g, '');
  return /^[+\d\s().\-ext]+$/i.test(s) && digits.length >= 7 && digits.length <= 15 ? s.slice(0, 40) : '';
}

const PARTS: Record<'street' | 'city' | 'state' | 'zip' | 'country' | 'location', string[]> = {
  street: ['companyaddress', 'address', 'streetaddress', 'street', 'address1', 'companystreet', 'companyaddress1'],
  city: ['city', 'companycity'],
  state: ['state', 'companystate', 'region', 'province', 'stateprovince'],
  zip: ['zip', 'zipcode', 'postalcode', 'postcode', 'companyzip', 'companypostalcode'],
  country: ['country', 'companycountry'],
  location: ['location', 'companylocation', 'hqlocation', 'headquarters', 'companyheadquarters', 'hq'],
};
const PHONE_KEYS = ['phone', 'phonenumber', 'mobile', 'mobilephone', 'directphone', 'workphone', 'companyphone', 'cell'];

/** The extras from one EmailBison lead (its fields and custom variables). Pure. */
export function leadExtrasFrom(lead: Record<string, any> | null | undefined): LeadExtras {
  if (!lead || typeof lead !== 'object') return { ...NO_EXTRAS };
  const vars = new Map<string, string>();
  for (const v of Array.isArray(lead.custom_variables) ? lead.custom_variables : []) {
    const k = norm(v?.name); const value = clean(v?.value);
    if (k && value && !vars.has(k)) vars.set(k, value);
  }
  const pick = (keys: string[], ok: (v: string) => boolean) => { for (const k of keys) { const v = vars.get(k) ?? clean(lead[k]); if (v && ok(v)) return v; } return ''; };
  const t = clean(lead.title);
  const title = t.length <= 120 && t.split(' ').length <= 16 && !/[?!{}<>]/.test(t) ? t : '';
  const phone = PHONE_KEYS.map((k) => phoneOf(vars.get(k) ?? lead[k])).find(Boolean) ?? '';
  const street = pick(PARTS.street, (v) => plausible(v, 100, 12) && /\d/.test(v));
  const city = pick(PARTS.city, (v) => plausible(v, 40, 5));
  const state = pick(PARTS.state, (v) => plausible(v, 40, 4));
  const zip = pick(PARTS.zip, (v) => /^[A-Za-z0-9 -]{3,10}$/.test(v));
  const country = pick(PARTS.country, (v) => plausible(v, 40, 4));
  const location = pick(PARTS.location, (v) => plausible(v, 100, 10));
  const cityLine = [city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const built = [street, cityLine, country].filter(Boolean).join(', ');
  // A country alone is not an address; a "location" is used only when nothing better is there.
  const address = street || city || state ? built : location;
  return { title, phone, address: address.slice(0, 200) };
}

/** Reads one lead by email in one workspace (EmailBison, the workspace's own key). */
export type BisonLeadRead = (workspaceId: number, email: string) => Promise<Record<string, any> | null>;

const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 4_000;
const cache = new Map<string, { at: number; v: LeadExtras }>();
export const _resetLeadInfoCache = () => cache.clear();

/** The extras for one lead (cached; never throws; never waits more than 4 s). */
export async function leadExtras(read: BisonLeadRead | undefined, workspaceId: number, email: string, now = Date.now()): Promise<LeadExtras> {
  const e = email.trim().toLowerCase();
  if (!read || !(workspaceId > 0) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return { ...NO_EXTRAS };
  const key = `${workspaceId}:${e}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.v;
  let timer: NodeJS.Timeout | undefined;
  const v = await Promise.race([
    Promise.resolve().then(() => read(workspaceId, e)).then(leadExtrasFrom).catch(() => null),
    new Promise<null>((r) => { timer = setTimeout(() => r(null), TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
  if (!v) return { ...NO_EXTRAS };
  if (cache.size > 2000) cache.clear();
  cache.set(key, { at: now, v });
  return v;
}
