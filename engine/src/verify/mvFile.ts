// Read a MillionVerifier result download, whatever shape it comes in (2026-11-30). Live: after the stall stop, file
// 32694659 (822 emails, stuck at 97%) went to "Needs review: MillionVerifier file is missing the email or result
// column": the download was not the CSV the strict reader expected. This reader:
//  - strips a BOM and blank lines, detects the delimiter (comma, semicolon or tab) and a file with no header row;
//  - finds the email column by name (email, email address, ...) or by content (the first column of emails);
//  - finds the result column by name (result, quality, status, mv_result, millionverifier result, verification
//    result, ...) or by content (the first column of verdict words: ok, good, catch_all, unknown, invalid, ...);
//  - reads a JSON array of rows too; any other JSON, a web page, a zip, an empty body or plain text is NOT a file,
//    and the reason quotes MillionVerifier's own answer (first 200 characters) so the Engine Message says what it was.
import { NeedsReviewError } from '../errors.js';

/** MillionVerifier's verdict words (result and quality columns), normalized: lower case, spaces and dashes as "_". */
export const GOOD_WORDS = ['ok', 'good', 'valid', 'deliverable'];
export const BAD_WORDS = ['invalid', 'bad', 'disposable', 'disabled', 'undeliverable', 'spamtrap'];
export const RISKY_WORDS = ['catch_all', 'catchall', 'unknown', 'risky', 'accept_all'];
/** Not checked (yet): a stopped or out-of-credits file. Never Good. */
export const PENDING_WORDS = ['', 'pending', 'unprocessed', 'not_processed', 'processing', 'in_progress', 'queued', 'unverified', 'not_verified', 'skipped', 'canceled', 'cancelled', 'stopped'];
export const normWord = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
const VERDICTS = new Set([...GOOD_WORDS, ...BAD_WORDS, ...RISKY_WORDS]);

const EMAIL_NAMES = ['email', 'email_address', 'emailaddress', 'e_mail', 'e_mail_address', 'mail', 'email_1', 'emails', 'work_email', 'contact_email'];
const RESULT_NAMES = ['result', 'mv_result', 'millionverifier_result', 'million_verifier_result', 'verification_result', 'status', 'quality', 'mv_quality', 'millionverifier_quality', 'verification_status', 'mv_status', 'verdict'];

/** A MillionVerifier file the engine could not read; `reason` quotes what came back. */
export class MvFileUnreadable extends NeedsReviewError {
  constructor(readonly reason: string) { super(reason); this.name = 'MvFileUnreadable'; }
}

export interface MvTable {
  header: string[];
  rows: string[][];
  emailCol: number;
  resultCol: number;
  delimiter: ',' | ';' | '\t';
  headerless: boolean;
  /** How each column was found. */
  found: { email: 'name' | 'content'; result: 'name' | 'content' };
}
export type MvRead = { ok: true; table: MvTable } | { ok: false; reason: string };

const LOOKS_EMAIL = /^[^\s@,;"]+@[^\s@,;"]+\.[^\s@,;"]+$/;
const quote = (s: string) => `"${s.replace(/\s+/g, ' ').trim().slice(0, 200)}"`;
const headName = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

function parseLine(line: string, d: string): string[] {
  const out: string[] = [];
  let v = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && q && line[i + 1] === '"') { v += '"'; i++; }
    else if (c === '"') q = !q;
    else if (c === d && !q) { out.push(v); v = ''; }
    else v += c;
  }
  out.push(v);
  return out.map((x) => x.trim());
}

/** The delimiter used most (outside quotes) in the first lines; comma when there is none. */
export function detectDelimiter(lines: string[]): ',' | ';' | '\t' {
  const count: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  for (const line of lines.slice(0, 5)) {
    let q = false;
    for (const c of line) { if (c === '"') q = !q; else if (!q && c in count) count[c]++; }
  }
  const best = (['\t', ';', ','] as const).reduce((a, b) => (count[b] >= count[a] ? b : a), ',' as ',' | ';' | '\t');
  return count[best] > 0 ? best : ',';
}

function sample(rows: string[][], col: number): string[] {
  const out: string[] = [];
  for (const r of rows) { const v = String(r[col] ?? '').trim(); if (v) out.push(v); if (out.length >= 200) break; }
  return out;
}
const share = (vals: string[], ok: (v: string) => boolean) => (vals.length ? vals.filter(ok).length / vals.length : 0);
const isVerdictish = (vals: string[]) => share(vals, (v) => VERDICTS.has(normWord(v)) || PENDING_WORDS.includes(normWord(v))) >= 0.8;
const hasVerdict = (vals: string[]) => vals.some((v) => VERDICTS.has(normWord(v)));

/** Read a download. Never throws: { ok: false, reason } says why it is not a result file. */
export function readMvFile(body: unknown): MvRead {
  if (typeof body !== 'string') return { ok: false, reason: `MillionVerifier download was not text (${typeof body})` };
  const text = body.replace(/^﻿/, '').replace(/\u0000/g, '');
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: 'MillionVerifier download was empty' };
  if (trimmed.startsWith('PK')) return { ok: false, reason: 'MillionVerifier download is a zip file, not a CSV' };
  if (/^<(!doctype|html|\?xml|body|head)/i.test(trimmed)) return { ok: false, reason: `MillionVerifier answered with a web page: ${quote(trimmed)}` };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { parsed = undefined; }
    // A JSON list of rows ([{"email":..,"result":..}]) is read like a CSV; any other JSON is MillionVerifier's answer.
    if (Array.isArray(parsed) && parsed.length && parsed.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
      const header = [...new Set(parsed.flatMap((r) => Object.keys(r as object)))];
      return fromRows(header, parsed.map((r) => header.map((h) => String((r as Record<string, unknown>)[h] ?? ''))), ',', false, trimmed);
    }
    return { ok: false, reason: `MillionVerifier answered: ${quote(trimmed)}` };
  }
  const lines = text.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '');
  const delimiter = detectDelimiter(lines);
  const first = parseLine(lines[0], delimiter);
  // No header row: the first line already holds an email.
  const headerless = first.some((c) => LOOKS_EMAIL.test(c));
  const width = Math.max(...lines.slice(0, 50).map((l) => parseLine(l, delimiter).length));
  const header = headerless ? Array.from({ length: width }, (_, i) => `column_${i + 1}`) : first;
  const rows = (headerless ? lines : lines.slice(1)).map((l) => parseLine(l, delimiter)).filter((r) => r.some((c) => c !== ''));
  return fromRows(header, rows, delimiter, headerless, trimmed);
}

function fromRows(header: string[], rows: string[][], delimiter: ',' | ';' | '\t', headerless: boolean, raw: string): MvRead {
  const names = header.map(headName);
  const cols = Array.from({ length: Math.max(names.length, ...rows.slice(0, 50).map((r) => r.length)) }, (_, i) => i);
  let emailCol = -1, emailHow: 'name' | 'content' = 'name';
  for (const n of EMAIL_NAMES) { const i = names.indexOf(n); if (i >= 0) { emailCol = i; break; } }
  if (emailCol < 0) {
    emailCol = cols.find((i) => { const v = sample(rows, i); return v.length > 0 && share(v, (x) => LOOKS_EMAIL.test(x)) >= 0.8; }) ?? -1;
    emailHow = 'content';
  }
  let resultCol = -1, resultHow: 'name' | 'content' = 'name';
  for (const n of RESULT_NAMES) {
    const i = names.indexOf(n);
    // A named column counts when its values are verdict words (or all empty: nothing checked yet).
    if (i >= 0 && i !== emailCol && (sample(rows, i).length === 0 || isVerdictish(sample(rows, i)))) { resultCol = i; break; }
  }
  if (resultCol < 0) {
    resultCol = cols.find((i) => { if (i === emailCol) return false; const v = sample(rows, i); return hasVerdict(v) && isVerdictish(v); }) ?? -1;
    resultHow = 'content';
  }
  if (emailCol >= 0 && resultCol >= 0) return { ok: true, table: { header, rows, emailCol, resultCol, delimiter, headerless, found: { email: emailHow, result: resultHow } } };
  // Plain text with no columns is MillionVerifier's own message (e.g. an error), not a file.
  if (emailCol < 0 && resultCol < 0 && header.length <= 1) return { ok: false, reason: `MillionVerifier answered: ${quote(raw)}` };
  const missing = emailCol < 0 && resultCol < 0 ? 'email and result columns' : emailCol < 0 ? 'email column' : 'result column';
  return { ok: false, reason: `MillionVerifier file is missing the ${missing} (columns: ${quote(header.join(delimiter === '\t' ? ' | ' : delimiter))}; ${rows.length} rows)` };
}

/** The table, or an MvFileUnreadable (a NeedsReviewError) quoting what came back. */
export function mvTable(body: unknown): MvTable {
  const r = readMvFile(body);
  if (!r.ok) throw new MvFileUnreadable(r.reason);
  return r.table;
}
