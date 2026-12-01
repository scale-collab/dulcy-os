// The prospect's time zone (Alex 2026-11-30: Echo offers meeting times in the PROSPECT's zone: a prospect in California
// gets Pacific times, not "3 or 6 pm Eastern"). Worked out from what we already have on the lead, first match wins:
//   1. EmailBison lead custom variables named like time zone / timezone / tz (an IANA name, or ET / PT / "Pacific" …);
//   2. a state / province / location / city / company location variable (or the lead's own address fields) that names
//      a US state (full name or 2-letter code, e.g. "Austin, TX", "California") or a Canadian province;
//   3. a US phone number's area code (lead phone, or a phone variable).
// Unknown → null: the caller keeps the client's own zone, as before. Booking always uses the client's calendar; only the
// times written in the reply are shown in this zone. Pure.

/** US states (and DC) → IANA. A state split across zones gets the zone most of its people are in. */
const STATE_TZ: Record<string, string> = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles', CO: 'America/Denver',
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', HI: 'Pacific/Honolulu',
  ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago', KS: 'America/Chicago', KY: 'America/New_York',
  LA: 'America/Chicago', ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago',
  MS: 'America/Chicago', MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago', NV: 'America/Los_Angeles', NH: 'America/New_York',
  NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago', OH: 'America/New_York',
  OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York', SC: 'America/New_York', SD: 'America/Chicago',
  TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver', VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles',
  WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver', PR: 'America/Puerto_Rico',
};
const STATE_NAMES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
  'washington dc': 'DC', 'washington d c': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO',
  montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD',
  tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'puerto rico': 'PR',
};
/** Canadian provinces (names and codes). */
const PROVINCE_TZ: Record<string, string> = {
  'british columbia': 'America/Vancouver', bc: 'America/Vancouver', alberta: 'America/Edmonton', ab: 'America/Edmonton', saskatchewan: 'America/Regina', sk: 'America/Regina',
  manitoba: 'America/Winnipeg', mb: 'America/Winnipeg', ontario: 'America/Toronto', on: 'America/Toronto', quebec: 'America/Toronto', qc: 'America/Toronto',
  'nova scotia': 'America/Halifax', ns: 'America/Halifax', 'new brunswick': 'America/Halifax', nb: 'America/Halifax', 'newfoundland': 'America/St_Johns', nl: 'America/St_Johns',
};
/** A few big cities named without a state. */
const CITY_TZ: Record<string, string> = {
  'los angeles': 'America/Los_Angeles', 'san francisco': 'America/Los_Angeles', 'san diego': 'America/Los_Angeles', 'san jose': 'America/Los_Angeles', seattle: 'America/Los_Angeles', portland: 'America/Los_Angeles',
  'las vegas': 'America/Los_Angeles', phoenix: 'America/Phoenix', denver: 'America/Denver', 'salt lake city': 'America/Denver', chicago: 'America/Chicago', dallas: 'America/Chicago',
  houston: 'America/Chicago', austin: 'America/Chicago', 'san antonio': 'America/Chicago', minneapolis: 'America/Chicago', nashville: 'America/Chicago', 'new york city': 'America/New_York',
  nyc: 'America/New_York', boston: 'America/New_York', miami: 'America/New_York', atlanta: 'America/New_York', toronto: 'America/Toronto', vancouver: 'America/Vancouver',
  london: 'Europe/London',
};
/** Short names written in a variable ("PT", "Pacific", "EST"). */
const ZONE_WORDS: Record<string, string> = {
  pt: 'America/Los_Angeles', pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles', pacific: 'America/Los_Angeles',
  mt: 'America/Denver', mst: 'America/Denver', mdt: 'America/Denver', mountain: 'America/Denver',
  ct: 'America/Chicago', cst: 'America/Chicago', cdt: 'America/Chicago', central: 'America/Chicago',
  et: 'America/New_York', est: 'America/New_York', edt: 'America/New_York', eastern: 'America/New_York',
};
/** US area codes by state (the common ones; an unknown code is simply unknown). */
const AREA_CODES: Record<string, string> = {
  CA: '209 213 279 310 323 341 350 408 415 424 442 510 530 559 562 619 626 628 650 657 661 669 707 714 747 760 805 818 820 831 840 858 909 916 925 949 951',
  WA: '206 253 360 425 509 564', OR: '458 503 541 971', NV: '702 725 775', AZ: '480 520 602 623 928', CO: '303 719 720 970 983', UT: '385 435 801',
  NM: '505 575', ID: '208 986', MT: '406', WY: '307', TX: '210 214 254 281 325 346 361 409 430 432 469 512 682 713 726 737 806 817 830 832 903 915 936 940 945 956 972 979',
  IL: '217 224 309 312 331 447 464 618 630 708 773 779 815 847 872', MN: '218 320 507 612 651 763 952', WI: '262 414 534 608 715 920', MO: '314 417 573 636 660 816',
  IA: '319 515 563 641 712', KS: '316 620 785 913', NE: '308 402 531', OK: '405 539 580 918', AR: '479 501 870', LA: '225 318 337 504 985', MS: '228 601 662 769',
  AL: '205 251 256 334 659 938', TN: '423 615 629 731 865 901 931', ND: '701', SD: '605', HI: '808', AK: '907',
  NY: '212 315 332 347 516 518 585 607 631 646 680 716 718 838 845 914 917 929 934', NJ: '201 551 609 640 732 848 856 862 908 973', PA: '215 223 267 272 412 445 484 570 582 610 717 724 814 835 878',
  MA: '339 351 413 508 617 774 781 857 978', CT: '203 475 860 959', RI: '401', NH: '603', VT: '802', ME: '207', DE: '302', MD: '227 240 301 410 443 667', DC: '202',
  VA: '276 434 540 571 703 757 804 826 948', WV: '304 681', NC: '252 336 704 743 828 910 919 980 984', SC: '803 839 843 854 864', GA: '229 404 470 478 678 706 762 770 912 943',
  FL: '239 305 321 352 386 407 448 561 656 689 727 754 772 786 813 850 863 904 941 954', OH: '216 220 234 283 326 330 380 419 440 513 567 614 740 937',
  MI: '231 248 269 313 517 586 616 734 810 906 947 989', IN: '219 260 317 463 574 765 812 930', KY: '270 364 502 606 859',
};
const AREA_TZ = new Map<string, string>(Object.entries(AREA_CODES).flatMap(([st, codes]) => codes.split(' ').map((c) => [c, STATE_TZ[st]] as [string, string])));

export interface LeadFacts {
  /** EmailBison custom variables ({name, value} list or a plain object). */
  vars?: { name?: string; value?: unknown }[] | Record<string, unknown>;
  /** Other address-like fields of the lead (state, city, location, company location, country…). */
  fields?: Record<string, unknown>;
  phone?: string;
}
export interface ProspectZone { tz: string; why: string }

const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9/_ ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** A zone written in a time zone field: an IANA name or a word ("Pacific", "PT", "EST"). Pure. */
export function zoneFromText(v: string): string | null {
  const raw = String(v ?? '').trim();
  if (/^[A-Za-z]+\/[A-Za-z_]+(\/[A-Za-z_]+)?$/.test(raw) && validTz(raw)) return raw;
  const w = norm(raw).replace(/\b(time|standard|daylight|zone|us|usa)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return ZONE_WORDS[w] ?? null;
}
/** A place ("Austin, TX", "California", "Toronto, Ontario", "San Francisco Bay Area") → zone. Pure. */
export function zoneFromPlace(v: string): string | null {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const n = norm(raw);
  // Two-letter state codes, written in capitals after a comma or alone ("Austin, TX", "CA", "TX 78701").
  const codes = [...raw.matchAll(/(?:^|[,\s])([A-Z]{2})(?=$|[\s,]|\s*\d{5})/g)].map((m) => m[1]);
  for (const c of codes.reverse()) if (STATE_TZ[c]) return STATE_TZ[c];
  // Full names: the longest first ("west virginia" before "virginia", "new york" before "york").
  const names = Object.keys(STATE_NAMES).sort((a, b) => b.length - a.length);
  for (const name of names) if (new RegExp(`(^|\\s)${name}(\\s|$)`).test(n)) {
    // "Washington" alone is the state; "Washington DC" is caught above (longer name first).
    return STATE_TZ[STATE_NAMES[name]];
  }
  const prov = Object.keys(PROVINCE_TZ).filter((k) => k.length > 2).sort((a, b) => b.length - a.length).find((k) => new RegExp(`(^|\\s)${k}(\\s|$)`).test(n));
  if (prov) return PROVINCE_TZ[prov];
  const city = Object.keys(CITY_TZ).sort((a, b) => b.length - a.length).find((k) => new RegExp(`(^|\\s)${k}(\\s|$)`).test(n));
  return city ? CITY_TZ[city] : null;
}
/** A US / Canada phone's area code → zone ("+1 (415) 555-0100" → Pacific). Pure. */
export function zoneFromPhone(v: string): string | null {
  const d = String(v ?? '').replace(/\D/g, '');
  // +1 / 1 and 10 digits, or 10 digits written without a country code ("+44 …" is not North American).
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : d.length === 10 && !/^\s*\+/.test(String(v)) ? d : '';
  if (ten.length !== 10) return null;
  return AREA_TZ.get(ten.slice(0, 3)) ?? null;
}

const TZ_KEY = /^(time ?zone|timezone|tz|lead ?time ?zone|prospect ?time ?zone)$/i;
const PLACE_KEY = /(state|province|region|city|location|address|hq|headquarters|country)/i;
const PHONE_KEY = /(phone|mobile|cell)/i;

/** The prospect's zone from the lead, or null (then the client's zone is used). Pure. */
export function prospectTimeZone(lead: LeadFacts): ProspectZone | null {
  const pairs: [string, string][] = [];
  const vars = lead.vars;
  if (Array.isArray(vars)) for (const v of vars) pairs.push([String(v?.name ?? ''), String(v?.value ?? '')]);
  else if (vars && typeof vars === 'object') for (const [k, v] of Object.entries(vars)) pairs.push([k, String(v ?? '')]);
  for (const [k, v] of Object.entries(lead.fields ?? {})) if (v !== null && v !== undefined && typeof v !== 'object') pairs.push([k, String(v)]);
  const clean = pairs.map(([k, v]) => [k.trim().replace(/[_-]+/g, ' '), v.trim()] as [string, string]).filter(([, v]) => v);
  for (const [k, v] of clean) if (TZ_KEY.test(k)) { const tz = zoneFromText(v); if (tz) return { tz, why: `${k}: ${v}` }; }
  // Person's own place before the company's ("company location" last).
  const places = clean.filter(([k]) => PLACE_KEY.test(k)).sort((a, b) => Number(/company/i.test(a[0])) - Number(/company/i.test(b[0])));
  for (const [k, v] of places) { const tz = zoneFromPlace(v); if (tz) return { tz, why: `${k}: ${v}` }; }
  const phones = [lead.phone ?? '', ...clean.filter(([k]) => PHONE_KEY.test(k)).map(([, v]) => v)].filter(Boolean);
  for (const p of phones) { const tz = zoneFromPhone(p); if (tz) return { tz, why: `phone area code ${p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').slice(0, 3)}` }; }
  return null;
}
