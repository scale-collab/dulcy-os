// "Get phone numbers" for a lead list (Alex 2026-11-30: a client buying a list tomorrow wants verified phone numbers).
//
//  - Who: the people in the list's Final tabs (Final Direct, Final Generic) of its Google Sheet: a row with a first
//    name or a LinkedIn URL. A role inbox (info@, no name, no LinkedIn) is not a person and is skipped.
//  - How: LeadMagic's Mobile Finder, one call per person (LeadMagic's bulk queue has no mobile product), in parallel
//    (LEADMAGIC_MOBILE_CONCURRENCY, default 20) and paced under LeadMagic's per-minute limit (LEADMAGIC_PER_MIN).
//    The call is given the work email and the LinkedIn URL.
//  - Cost: LEADMAGIC_MOBILE_CREDITS (default 5) per number FOUND; nothing when none is found. The preview shows the
//    count and the most it can cost before anything runs; only the confirmed press spends.
//  - Never paid twice: every answer is kept in the contact store (lead_phones, one row per person for every list), so
//    a person already looked up (this list or another) is reused for free; each call also has a receipt first
//    (JobContext.paid, record scope), so a retry of the same list never calls again; an unclear call (network cut) is
//    never retried by itself.
//  - Where: "Phone" and "Phone Verified" columns in both Final tabs (other columns kept), the contact store, and the
//    list's own contacts (lead_contacts.phone / phone_verified). Engine Message: "Phones found: N of M (X%)".
//  - Verified = LeadMagic's Mobile Finder returned the number and it is a well-formed phone number (7-15 digits).
//    No call is placed to test it.
//  - LinkedIn first (Alex 2026-11-30: "LeadMagic's mobile finder works from the LinkedIn profile"): a person with no
//    LinkedIn URL is searched on Google through Serper ("<first> <last> <company> LinkedIn", SERPER_API_KEY, about
//    $0.001 a search); the FIRST linkedin.com/in/ result is taken only when it names the person (first and last name in
//    its title or profile slug), else none. Found URLs go to the contact store (lead_linkedin: one row per person, so a
//    search is never paid twice, this list or another) and to the sheet's LinkedIn URL column, with "LinkedIn Source" =
//    "found by search". No key = no search: those people are skipped and counted. Neither LeadMagic's nor DiscoLike's
//    client here has a name -> LinkedIn profile finder (checked 2026-11-30: LeadMagic = email finder / validation /
//    mobile finder / bulk; DiscoLike = company search and contact discovery by company), so Serper is the only one.
//    Then the Mobile Finder runs for everyone WITH a LinkedIn URL (and the work email); no LinkedIn = no lookup.
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { SheetsClient } from '../providers/google.js';

export const PHONE_TABS = ['Final Direct', 'Final Generic'] as const;
export const PHONE_COLUMNS = ['Phone', 'Phone Verified'] as const;
export const LINKEDIN_SOURCE = 'found by search';

export interface PhoneCandidate {
  key: string; email: string; linkedin: string; tab: string;
  /** For the LinkedIn search (2026-11-30). */
  first?: string; last?: string; company?: string;
  /** The LinkedIn URL came from the search (this run or the contact store), not from the sheet. */
  liFound?: boolean;
}
export interface PhoneAnswer { status: 'found' | 'none'; phone: string; verified: boolean; credits: number }

const low = (v: unknown) => (v === undefined || v === null ? '' : String(v)).trim().toLowerCase();
/** linkedin.com/in/<name> (no scheme, www, query or trailing slash), or ''. Pure. */
export function linkedinPath(v: unknown): string {
  const s = low(v).replace(/^https?:\/\//, '').replace(/^([a-z]{2,3}\.)?www\./, '').replace(/^[a-z]{2}\.linkedin/, 'linkedin').split(/[?#]/)[0].replace(/\/+$/, '');
  return /^linkedin\.com\/(in|pub)\/[^/\s]+/.test(s) ? s : '';
}
/** The person's key in the contact store: the work email, else the LinkedIn profile. Pure. */
export function phoneKey(email: unknown, linkedin: unknown): string {
  const e = low(email);
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return `email:${e}`;
  const l = linkedinPath(linkedin);
  return l ? `li:${l}` : '';
}
const col = (head: string[], name: string) => head.findIndex((h) => low(h) === name.toLowerCase());

/** The people in the Final tabs (first name or LinkedIn URL), one per key, in tab order. Pure. */
export function candidatesFromTabs(tabs: Record<string, string[][]>): PhoneCandidate[] {
  const out: PhoneCandidate[] = []; const seen = new Set<string>();
  for (const tab of PHONE_TABS) {
    const rows = tabs[tab] ?? [];
    const head = (rows[0] ?? []).map((h) => String(h ?? ''));
    const ei = col(head, 'Email'), fi = col(head, 'First Name'), li = col(head, 'LinkedIn URL'), lni = col(head, 'Last Name');
    const ci = col(head, 'Company') >= 0 ? col(head, 'Company') : col(head, 'Company Name'), di = col(head, 'Domain');
    for (const r of rows.slice(1)) {
      const email = ei >= 0 ? low(r[ei]) : '', first = fi >= 0 ? String(r[fi] ?? '').trim() : '', linkedin = li >= 0 ? String(r[li] ?? '').trim() : '';
      const last = lni >= 0 ? String(r[lni] ?? '').trim() : '';
      const company = (ci >= 0 ? String(r[ci] ?? '').trim() : '') || (di >= 0 ? String(r[di] ?? '').trim() : '') || (email.split('@')[1] ?? '');
      if (!first && !linkedinPath(linkedin)) continue;
      const key = phoneKey(email, linkedin);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, email: key.startsWith('email:') ? email : '', linkedin: linkedinPath(linkedin) ? linkedin : '', tab, first, last, company });
    }
  }
  return out;
}

/** A phone number as written: "+" and 7-15 digits (the "+" kept only when it was given), or null. Pure. */
export function normalizePhone(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `${/^\s*(\+|00)/.test(s) ? '+' : ''}${s.trim().startsWith('00') ? digits.slice(2) : digits}`;
}

/** LeadMagic's Mobile Finder answer → found / none. Pure. */
export function mapMobile(ans: any): PhoneAnswer {
  const raw = ans?.mobile_number ?? ans?.mobileNumber ?? ans?.mobile ?? ans?.phone ?? ans?.data?.mobile_number ?? '';
  const credits = Number(ans?.credits_consumed ?? ans?.creditsConsumed ?? 0) || 0;
  const text = String(raw ?? '').trim();
  if (!text) return { status: 'none', phone: '', verified: false, credits };
  const phone = normalizePhone(text);
  return phone ? { status: 'found', phone, verified: true, credits } : { status: 'found', phone: text.slice(0, 40), verified: false, credits };
}

/** The body for one person: work email and/or LinkedIn URL. Pure. */
export function mobileBody(c: PhoneCandidate): { work_email?: string; profile_url?: string } {
  return { ...(c.email ? { work_email: c.email } : {}), ...(c.linkedin ? { profile_url: c.linkedin.startsWith('http') ? c.linkedin : `https://${linkedinPath(c.linkedin)}` } : {}) };
}
/** The receipt call key of one person (record scope: the list). */
export const mobileCallKey = (key: string) => `mobile:${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;

// ---------- LinkedIn first (2026-11-30) ----------
/** Letters only, no accents, lower case, as words. Pure. */
const words = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
/** The Google query for one person: "first last company LinkedIn". Pure. */
export function linkedinQuery(c: Pick<PhoneCandidate, 'first' | 'last' | 'company'>): string {
  return [c.first, c.last, c.company, 'LinkedIn'].map((x) => String(x ?? '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
}
/** Whether a search result names the person: every word of the first and last name in the title's name part or in the profile slug. Pure. */
export function resultNamesPerson(r: { title: string; link: string }, first: string, last: string): boolean {
  const f = words(first), l = words(last);
  if (!f.length || !l.length) return false;
  const titleName = words(String(r.title ?? '').split(/\s[-–—|]\s|\|/)[0] ?? '');
  const slug = words((linkedinPath(r.link).split('/')[2] ?? '').replace(/-/g, ' '));
  const has = (hay: string[]) => f.every((w) => hay.includes(w)) && l.every((w) => hay.includes(w));
  return has(titleName) || has(slug);
}
/** The first linkedin.com/in/ result, if it names the person; else ''. Pure. */
export function pickLinkedin(results: { title: string; link: string }[], first: string, last: string): string {
  const firstLi = results.find((r) => /^linkedin\.com\/in\//.test(linkedinPath(r.link)));
  if (!firstLi || !resultNamesPerson(firstLi, first, last)) return '';
  return `https://www.${linkedinPath(firstLi.link)}`;
}
/** The receipt call key of one search (record scope: the list). */
export const searchCallKey = (key: string) => `li-search:${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
export interface LinkedinAnswer { status: 'found' | 'none'; linkedin: string }
export async function savedLinkedins(db: Db, keys: string[]): Promise<Map<string, LinkedinAnswer>> {
  if (!keys.length) return new Map();
  const r = await db.query(`SELECT contact_key, linkedin, status FROM lead_linkedin WHERE contact_key = ANY($1::text[])`, [keys]);
  return new Map(r.rows.map((x) => [String(x.contact_key), { status: x.status, linkedin: String(x.linkedin) } as LinkedinAnswer]));
}
export async function saveLinkedin(db: Db, listId: string, c: PhoneCandidate, query: string, a: LinkedinAnswer): Promise<void> {
  await db.query(
    `INSERT INTO lead_linkedin (contact_key, email, first_name, last_name, company, query, linkedin, status, source, first_list) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'serper',$9)
     ON CONFLICT (contact_key) DO NOTHING`,
    [c.key, c.email, c.first ?? '', c.last ?? '', c.company ?? '', query.slice(0, 300), a.linkedin, a.status, listId]);
}
/**
 * Who gets what (pure): `known` = already looked up for a phone (reused free); the others with a LinkedIn URL (the
 * sheet, or found by an earlier search: liStore) get a phone lookup; without one: searched when search is on, there is
 * a first and last name and no earlier search; else skipped (counted).
 */
export function planPhones(cands: PhoneCandidate[], known: Map<string, PhoneAnswer>, liStore: Map<string, LinkedinAnswer>, searchOn: boolean) {
  const all: PhoneCandidate[] = cands.map((c) => {
    if (c.linkedin) return c;
    const s = liStore.get(c.key);
    return s?.status === 'found' && s.linkedin ? { ...c, linkedin: s.linkedin, liFound: true } : c;
  });
  const open = all.filter((c) => !known.has(c.key));
  const noLi = open.filter((c) => !c.linkedin);
  const searchable = noLi.filter((c) => !liStore.has(c.key) && c.first && c.last);
  return {
    all, haveLinkedIn: all.filter((c) => c.linkedin).length,
    lookUp: open.filter((c) => c.linkedin), toSearch: searchOn ? searchable : [], noKey: searchOn ? 0 : searchable.length,
    searchedNone: noLi.filter((c) => liStore.get(c.key)?.status === 'none').length,
    noName: noLi.filter((c) => !liStore.has(c.key) && !(c.first && c.last)).length,
  };
}
/** A tab with the found LinkedIn URLs filled in (only where the cell was empty) and "LinkedIn Source" = found by search. Pure. */
export function withLinkedinColumns(rows: string[][], found: Map<string, string>): string[][] {
  if (!rows.length || !found.size) return rows;
  const head = [...rows[0].map((h) => String(h ?? ''))];
  const ei = col(head, 'Email');
  let li = col(head, 'LinkedIn URL'), si = col(head, 'LinkedIn Source');
  if (li < 0) { head.push('LinkedIn URL'); li = head.length - 1; }
  if (si < 0) { head.push('LinkedIn Source'); si = head.length - 1; }
  return [head, ...rows.slice(1).map((r) => {
    const row = [...r.map((v) => String(v ?? ''))];
    while (row.length < head.length) row.push('');
    if (!linkedinPath(row[li])) {
      const url = found.get(phoneKey(ei >= 0 ? row[ei] : '', ''));
      if (url) { row[li] = url; row[si] = LINKEDIN_SOURCE; }
    }
    return row;
  })];
}

// ---------- the contact store ----------
export async function savedPhones(db: Db, keys: string[]): Promise<Map<string, PhoneAnswer>> {
  if (!keys.length) return new Map();
  const r = await db.query(`SELECT contact_key, phone, verified, status, credits FROM lead_phones WHERE contact_key = ANY($1::text[])`, [keys]);
  return new Map(r.rows.map((x) => [String(x.contact_key), { status: x.status, phone: String(x.phone), verified: x.verified === true, credits: Number(x.credits) || 0 } as PhoneAnswer]));
}
export async function savePhone(db: Db, listId: string, c: PhoneCandidate, a: PhoneAnswer): Promise<void> {
  await db.query(
    `INSERT INTO lead_phones (contact_key, email, linkedin, phone, verified, status, credits, first_list) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (contact_key) DO NOTHING`,
    [c.key, c.email, linkedinPath(c.linkedin), a.phone, a.verified, a.status, a.credits, listId]);
}
/** The list's own contacts carry the phone too (by email). */
export async function markListContacts(db: Db, listId: string, found: Map<string, PhoneAnswer>): Promise<number> {
  const rows = [...found].filter(([k]) => k.startsWith('email:'));
  if (!rows.length) return 0;
  const r = await db.query(
    `UPDATE lead_contacts c SET phone = u.p, phone_verified = u.v FROM unnest($2::text[], $3::text[], $4::bool[]) AS u(e, p, v)
     WHERE c.list_id = $1 AND lower(c.email) = u.e`,
    [listId, rows.map(([k]) => k.slice(6)), rows.map(([, a]) => a.phone), rows.map(([, a]) => a.verified)]);
  return r.rowCount ?? 0;
}

// ---------- the sheet ----------
type Sheets = Pick<SheetsClient, 'tab' | 'ensureTab' | 'clearTab' | 'writeRows'>;
export async function readFinalTabs(sheets: Pick<SheetsClient, 'tab'>, sheetId: string): Promise<Record<string, string[][]>> {
  const out: Record<string, string[][]> = {};
  for (const tab of PHONE_TABS) { try { out[tab] = await sheets.tab(sheetId, tab); } catch { out[tab] = []; } }
  return out;
}
/** A tab with Phone + Phone Verified filled from the answers (columns added at the end when missing; others kept). Pure. */
export function withPhoneColumns(rows: string[][], answers: Map<string, PhoneAnswer>): string[][] {
  if (!rows.length) return rows;
  const head = [...rows[0].map((h) => String(h ?? ''))];
  const ei = col(head, 'Email'), li = col(head, 'LinkedIn URL');
  let pi = col(head, 'Phone'), vi = col(head, 'Phone Verified');
  if (pi < 0) { head.push('Phone'); pi = head.length - 1; }
  if (vi < 0) { head.push('Phone Verified'); vi = head.length - 1; }
  return [head, ...rows.slice(1).map((r) => {
    const row = [...r.map((v) => String(v ?? ''))];
    while (row.length < head.length) row.push('');
    const a = answers.get(phoneKey(ei >= 0 ? row[ei] : '', li >= 0 ? row[li] : ''));
    if (a) { row[pi] = a.phone; row[vi] = a.status === 'found' ? (a.verified ? 'Yes' : 'No (not a well-formed number)') : 'No (none found)'; }
    return row;
  })];
}
export async function writePhoneColumns(sheets: Sheets, sheetId: string, answers: Map<string, PhoneAnswer>, linkedins: Map<string, string> = new Map()): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const tab of PHONE_TABS) {
    let rows: string[][];
    try { rows = await sheets.tab(sheetId, tab); } catch { continue; }
    if (!rows.length) continue;
    const next = withPhoneColumns(withLinkedinColumns(rows, linkedins), answers);
    await sheets.clearTab(sheetId, tab);
    await sheets.writeRows(sheetId, tab, 1, next);
    out[tab] = next.length - 1;
  }
  return out;
}

// ---------- preview and the message ----------
export interface PhonePreview {
  sheetId: string; contacts: number; known: number; knownWithPhone: number;
  /** Leads with a LinkedIn URL already (the sheet, or found by an earlier search). */
  haveLinkedIn: number;
  /** Leads to search for a LinkedIn profile now, and what it costs (US$, Serper); searchOn = SERPER_API_KEY is set. */
  toSearch: number; searchCost: number; searchOn: boolean;
  /** Left out: no LinkedIn and no SERPER_API_KEY / no first + last name / searched before with none found. */
  skippedNoKey: number; skippedNoName: number; searchedNone: number;
  /** Phone lookups at most (everyone with a LinkedIn URL not looked up before + everyone searched now), and the most it can cost. */
  toLookUp: number; perNumber: number; maxCredits: number; text: string;
}
/** "$0.08", "$0.001", "$1.25". Pure. */
export const usd = (x: number) => `$${x >= 1 ? x.toFixed(2) : String(Math.round(x * 1000) / 1000)}`;
export function previewText(p: Omit<PhonePreview, 'text' | 'sheetId'>): string {
  if (!p.contacts) return 'No people in the Final tabs yet (run Verify first).';
  const n = (x: number) => x.toLocaleString('en-US');
  const parts = [`${n(p.contacts)} leads in the Final tabs; ${n(p.haveLinkedIn)} already have LinkedIn.`];
  if (p.toSearch) parts.push(`${n(p.toSearch)} will be searched for a LinkedIn profile (Serper, about ${usd(p.searchCost)}).`);
  if (p.skippedNoKey) parts.push(`${n(p.skippedNoKey)} without LinkedIn are skipped: SERPER_API_KEY is not set on the server.`);
  if (p.skippedNoName) parts.push(`${n(p.skippedNoName)} without LinkedIn have no first and last name to search: skipped.`);
  if (p.searchedNone) parts.push(`${n(p.searchedNone)} were searched before with no profile found: skipped (never paid twice).`);
  parts.push(`Phone lookups: at most ${n(p.toLookUp)} with LeadMagic, at most ${n(p.maxCredits)} credits (${p.perNumber} per number found; nothing when none is found).`);
  if (p.known) parts.push(`${n(p.known)} already looked up before (${n(p.knownWithPhone)} with a number): free.`);
  return parts.join(' ');
}
/** Free: who would be searched and looked up, and the most it can cost. */
export async function phonePreview(db: Db, sheets: Pick<SheetsClient, 'tab'>, listId: string, perNumber: number, search: { on: boolean; costPerSearch: number } = { on: false, costPerSearch: 0.001 }): Promise<PhonePreview | { error: string }> {
  const s = (await db.query(`SELECT sheet_id FROM lead_list_sheets WHERE list_id=$1 AND kind='companies'`, [listId])).rows[0];
  if (!s) return { error: 'This list has no engine sheet yet: run Expand Companies, Find Contacts and Verify first.' };
  const cands = candidatesFromTabs(await readFinalTabs(sheets, String(s.sheet_id)));
  const known = await savedPhones(db, cands.map((c) => c.key));
  const liStore = await savedLinkedins(db, cands.filter((c) => !c.linkedin).map((c) => c.key));
  const plan = planPhones(cands, known, liStore, search.on);
  const toLookUp = plan.lookUp.length + plan.toSearch.length;
  const p = {
    contacts: cands.length, known: known.size, knownWithPhone: [...known.values()].filter((a) => a.status === 'found').length,
    haveLinkedIn: plan.haveLinkedIn, toSearch: plan.toSearch.length, searchCost: Math.round(plan.toSearch.length * search.costPerSearch * 1000) / 1000, searchOn: search.on,
    skippedNoKey: plan.noKey, skippedNoName: plan.noName, searchedNone: plan.searchedNone,
    toLookUp, perNumber, maxCredits: toLookUp * perNumber,
  };
  return { sheetId: String(s.sheet_id), ...p, text: previewText(p) };
}
/** "Phones found: N of M (X%)". Pure. */
export function phonesLine(found: number, total: number): string {
  const pct = total ? Math.round((found / total) * 1000) / 10 : 0;
  return `Phones found: ${found.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} (${pct}%)`;
}

// ---------- phone numbers on a list-only list (Alex 2026-12-02) ----------
// "phone numbers as well with the email": a list card can ask for mobile numbers (LeadMagic Mobile Finder, the step
// above), business numbers (the company's main line from its own website: DiscoGen, the lead list's Run Enrichment
// step), both, or none. All prepaid credits: the list card's ✅ is the go, no second card (Alex 2026-12-02).
export type PhonesKind = 'mobile' | 'business' | 'both' | 'none';
export const PHONES_KINDS: PhonesKind[] = ['mobile', 'business', 'both', 'none'];
/** The kind as stored; an older card's `phones: true` = mobile; anything else = none. Pure. */
export function phonesKind(x: unknown): PhonesKind {
  if (x === true) return 'mobile';
  const s = String(x ?? '').trim().toLowerCase();
  if (s === 'mobiles' || s === 'cell' || s === 'cells') return 'mobile';
  if (s === 'office') return 'business';
  return (PHONES_KINDS as string[]).includes(s) ? (s as PhonesKind) : 'none';
}
export const wantsMobile = (k: PhonesKind) => k === 'mobile' || k === 'both';
export const wantsBusiness = (k: PhonesKind) => k === 'business' || k === 'both';
/** The words the card and the messages use for each kind (in the order the pipeline runs them). Pure. */
export const MOBILE_WORDS = 'mobile numbers (LeadMagic)';
export const BUSINESS_WORDS = 'business numbers (DiscoGen, from each company\'s website)';
export function phonesWords(k: PhonesKind): string {
  return k === 'both' ? `${BUSINESS_WORDS} + ${MOBILE_WORDS}` : k === 'mobile' ? MOBILE_WORDS : k === 'business' ? BUSINESS_WORDS : 'no phone numbers (emails only)';
}

/** The sheet column the business number goes in (both Final tabs). */
export const BUSINESS_PHONE_COLUMN = 'Business Phone';
/**
 * The DiscoGen prompt for the business number, ready to run (the prompt compiler's format: INPUTS / VARIABLE / SCOPE /
 * OBJECTIVE / RESEARCH INSTRUCTIONS / RESTRICTIONS / FALLBACK / OUTPUT). Written here, not by the "Prepare Enrichment
 * Prompt" AI call: one fixed variable needs no compiling, and that step adds a copy fallback phrase ("your main line"),
 * while a list wants an empty cell when the site has no number (never invented). The FALLBACK has no "return exactly"
 * phrase on purpose: the run's fallback filler finds none and leaves the cell empty.
 */
export const BUSINESS_PHONE_PROMPT = `# ENRICHMENT PROMPT
Find each company's main business phone number on the company's own website. One value per company, shared by everyone at it.

# INPUTS
- Company Name: the company's name
- Website: the company's website (domain)

# VARIABLE: ${BUSINESS_PHONE_COLUMN}
## SCOPE
company
## OBJECTIVE
The company's main business (office) phone number: the number a customer calls, as published on the company's own website.
## RESEARCH INSTRUCTIONS
1. Open the supplied website only. Check the header and the footer first, then the Contact / Contact Us page, then the About, Locations and Support pages.
2. Take the main line: the number shown for general enquiries, sales or the office. With several locations, take the head office, else the first main number listed.
3. Write it as shown on the site, with the country code when the site shows one (e.g. "(555) 010-1234" or "+1 555 010 1234"). Keep an extension only when it is part of the main line.
## RESTRICTIONS
- Only the company's own website: never a directory, a search result, a social profile or another company's site.
- Never a person's mobile number, a fax number, or a number from an ad or a third-party widget.
- Never invent, guess or complete a number. If it is not clearly on the site, there is no value.
## FALLBACK
No number clearly published on the company's own website: leave the value empty (an empty string). Never a placeholder or a phrase.
## OUTPUT
JSON only, one key: {"businessPhone": "<the number as shown on the site>"}. Not found: {"businessPhone": ""}`;
