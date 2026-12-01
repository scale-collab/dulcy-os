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
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { SheetsClient } from '../providers/google.js';

export const PHONE_TABS = ['Final Direct', 'Final Generic'] as const;
export const PHONE_COLUMNS = ['Phone', 'Phone Verified'] as const;

export interface PhoneCandidate { key: string; email: string; linkedin: string; tab: string }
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
    const ei = col(head, 'Email'), fi = col(head, 'First Name'), li = col(head, 'LinkedIn URL');
    for (const r of rows.slice(1)) {
      const email = ei >= 0 ? low(r[ei]) : '', first = fi >= 0 ? String(r[fi] ?? '').trim() : '', linkedin = li >= 0 ? String(r[li] ?? '').trim() : '';
      if (!first && !linkedinPath(linkedin)) continue;
      const key = phoneKey(email, linkedin);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, email: key.startsWith('email:') ? email : '', linkedin: linkedinPath(linkedin) ? linkedin : '', tab });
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
export async function writePhoneColumns(sheets: Sheets, sheetId: string, answers: Map<string, PhoneAnswer>): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const tab of PHONE_TABS) {
    let rows: string[][];
    try { rows = await sheets.tab(sheetId, tab); } catch { continue; }
    if (!rows.length) continue;
    const next = withPhoneColumns(rows, answers);
    await sheets.clearTab(sheetId, tab);
    await sheets.writeRows(sheetId, tab, 1, next);
    out[tab] = next.length - 1;
  }
  return out;
}

// ---------- preview and the message ----------
export interface PhonePreview { sheetId: string; contacts: number; known: number; knownWithPhone: number; toLookUp: number; perNumber: number; maxCredits: number; text: string }
export function previewText(p: Omit<PhonePreview, 'text' | 'sheetId'>): string {
  if (!p.contacts) return 'No people in the Final tabs yet (run Verify first).';
  const n = (x: number) => x.toLocaleString('en-US');
  return `${n(p.contacts)} people in the Final tabs. ${n(p.toLookUp)} to look up with LeadMagic: at most ${n(p.maxCredits)} credits (${p.perNumber} per number found; nothing when none is found).`
    + (p.known ? ` ${n(p.known)} already looked up before (${n(p.knownWithPhone)} with a number): free.` : '');
}
/** Free: who would be looked up and the most it can cost. */
export async function phonePreview(db: Db, sheets: Pick<SheetsClient, 'tab'>, listId: string, perNumber: number): Promise<PhonePreview | { error: string }> {
  const s = (await db.query(`SELECT sheet_id FROM lead_list_sheets WHERE list_id=$1 AND kind='companies'`, [listId])).rows[0];
  if (!s) return { error: 'This list has no engine sheet yet: run Expand Companies, Find Contacts and Verify first.' };
  const cands = candidatesFromTabs(await readFinalTabs(sheets, String(s.sheet_id)));
  const known = await savedPhones(db, cands.map((c) => c.key));
  const toLookUp = cands.length - known.size;
  const p = { contacts: cands.length, known: known.size, knownWithPhone: [...known.values()].filter((a) => a.status === 'found').length, toLookUp, perNumber, maxCredits: toLookUp * perNumber };
  return { sheetId: String(s.sheet_id), ...p, text: previewText(p) };
}
/** "Phones found: N of M (X%)". Pure. */
export function phonesLine(found: number, total: number): string {
  const pct = total ? Math.round((found / total) * 1000) / 10 : 0;
  return `Phones found: ${found.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} (${pct}%)`;
}
