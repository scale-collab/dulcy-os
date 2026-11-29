// HQ Chat files (Alex 2026-11-29): "in HQ Chat with the AI agents, Alex can attach documents, photos and
// PDFs to share with an agent, and agents can send files back to him (e.g. a client report)."
//
//   • Upload (owner only): POST /hq/api/chat/files?name=<file name> with the raw bytes. The type is decided
//     by the content (magic bytes, the zip's own parts, valid UTF-8), never by the browser: a file whose
//     content does not match its extension is refused. Images png/jpg/webp/gif, PDF, docx, xlsx, csv,
//     txt, md. HEIC is refused with a clear message (the browser turns iPhone photos into JPEG first).
//     HQ_CHAT_FILE_MAX_MB (20) per file, HQ_CHAT_FILES_PER_MESSAGE (5) per message.
//   • The bytes live on the server disk (HQ_CHAT_FILES_DIR, a persistent volume), the facts in
//     hq_chat_files. Served only to the owner by GET /hq/api/chat/files/<id> (Content-Disposition,
//     nosniff, no caching by others). Never public; the client portal never reaches it.
//   • The agent reads them with the message (chat is an in-engine Claude call): images and PDFs as native
//     image / document blocks, docx / xlsx / csv / txt / md as text read here (no new dependency: a small
//     zip reader over node:zlib). Bounded per turn (HQ_CHAT_FILES_MODEL_MAX_MB, HQ_CHAT_PDF_MAX_PAGES,
//     HQ_CHAT_FILE_TEXT_MAX); a file over the bound is not read and the chat says so.
//   • An agent sends a file back with its attach_file tool (CSV, Markdown, text or a simple PDF report),
//     stored the same way and shown in the thread with Open and Download. Files stay in HQ chat.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type http from 'node:http';
import type Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';

export type FileKind = 'image' | 'pdf' | 'docx' | 'xlsx' | 'csv' | 'txt' | 'md';
export interface ChatFile { id: number; name: string; mime: string; kind: FileKind; size: number; direction: 'in' | 'out'; uploader: string; created: string }
export type FilesCfg = Pick<Config, 'hqChatFilesDir' | 'hqChatFileMaxBytes' | 'hqChatFilesPerMessage' | 'hqChatFilesModelMaxBytes' | 'hqChatPdfMaxPages' | 'hqChatFileTextMax'>;

/** The extensions HQ accepts, and what each one must contain. */
const EXT: Record<string, { kind: FileKind; mime: string }> = {
  png: { kind: 'image', mime: 'image/png' }, jpg: { kind: 'image', mime: 'image/jpeg' }, jpeg: { kind: 'image', mime: 'image/jpeg' },
  webp: { kind: 'image', mime: 'image/webp' }, gif: { kind: 'image', mime: 'image/gif' },
  pdf: { kind: 'pdf', mime: 'application/pdf' },
  docx: { kind: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { kind: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  csv: { kind: 'csv', mime: 'text/csv; charset=utf-8' }, txt: { kind: 'txt', mime: 'text/plain; charset=utf-8' }, md: { kind: 'md', mime: 'text/markdown; charset=utf-8' },
};
export const ALLOWED_EXTENSIONS = Object.keys(EXT);
export const HEIC_REFUSED = 'HEIC photos cannot be read yet. On iPhone, pick the photo from the 📎 button in HQ (it is turned into JPEG), or export it as JPEG first.';
const TYPES_LINE = 'Send an image (PNG, JPG, WebP, GIF), a PDF, a Word document (.docx), a spreadsheet (.xlsx), or a CSV, TXT or Markdown file.';

/** "Report Q4.PDF" → "pdf". */
const extOf = (name: string) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim()); return m ? m[1].toLowerCase() : ''; };

/** A safe display name: no path, no control characters, at most 120 characters, the extension kept. */
export function cleanName(raw: string): string {
  let n = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  n = n.replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (n.length > 120) { const e = extOf(n); n = `${n.slice(0, 120 - e.length - 1).trim()}.${e}`; }
  return n;
}

const startsWith = (b: Buffer, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, Math.min(to, b.length)).toString('latin1');

/** What the bytes are, by content only. Null = none of HQ's binary types. Pure. */
export function sniffBinary(b: Buffer): { kind: 'png' | 'jpeg' | 'gif' | 'webp' | 'heic' | 'pdf' | 'zip' } | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'png' };
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { kind: 'jpeg' };
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return { kind: 'gif' };
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return { kind: 'webp' };
  if (ascii(b, 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|heif|avif)$/.test(ascii(b, 8, 12))) return { kind: 'heic' };
  if (ascii(b, 0, 1024).includes('%PDF-')) return { kind: 'pdf' };
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return { kind: 'zip' };
  return null;
}

/** Plain UTF-8 text: decodes strictly, no NUL bytes. Pure. */
export function isUtf8Text(b: Buffer): boolean {
  if (b.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch { return false; }
}

const KIND_WORD: Record<string, string> = { png: 'a PNG image', jpeg: 'a JPEG image', gif: 'a GIF image', webp: 'a WebP image', heic: 'a HEIC photo', pdf: 'a PDF', zip: 'a zip file', docx: 'a Word document', xlsx: 'a spreadsheet', text: 'plain text', other: 'not a type HQ reads' };

/**
 * Check one upload: the extension must be one HQ reads and the content must be that type (sniffed). Pure.
 * Answers the stored type, or a plain error for Alex.
 */
export function checkUpload(rawName: string, b: Buffer, maxBytes: number): { name: string; kind: FileKind; mime: string } | { status: number; error: string } {
  const name = cleanName(rawName);
  if (!name || !extOf(name)) return { status: 400, error: `The file needs a name with its extension. ${TYPES_LINE}` };
  if (b.length === 0) return { status: 400, error: `${name} is empty.` };
  if (b.length > maxBytes) return { status: 413, error: `${name} is ${mb(b.length)}: the limit is ${mb(maxBytes)} per file.` };
  const ext = extOf(name);
  const sn = sniffBinary(b);
  if (ext === 'heic' || ext === 'heif' || sn?.kind === 'heic') return { status: 415, error: HEIC_REFUSED };
  const want = EXT[ext];
  if (!want) return { status: 415, error: `.${ext} files cannot be attached. ${TYPES_LINE}` };
  let got: string;
  if (sn?.kind === 'zip') got = zipKind(b) ?? 'zip';
  else if (sn) got = sn.kind;
  else got = isUtf8Text(b) ? 'text' : 'other';
  const ok = want.kind === 'image' ? (ext === 'png' ? got === 'png' : ext === 'gif' ? got === 'gif' : ext === 'webp' ? got === 'webp' : got === 'jpeg')
    : want.kind === 'pdf' ? got === 'pdf'
      : want.kind === 'docx' || want.kind === 'xlsx' ? got === want.kind
        : got === 'text';
  if (!ok) return { status: 415, error: `${name} says .${ext} but its content is ${KIND_WORD[got] ?? 'something else'}. Nothing was saved.` };
  return { name, kind: want.kind, mime: want.mime };
}

export const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

// ---------- A small zip reader (docx / xlsx are zip files), no dependency ----------

interface ZipEntry { name: string; method: number; csize: number; usize: number; offset: number }
const ZIP_MAX_OUT = 60 * 1024 * 1024;

/** The entries of a zip, from its central directory. Null when it is not a readable (non-ZIP64) zip. Pure. */
export function zipEntries(b: Buffer): ZipEntry[] | null {
  const from = Math.max(0, b.length - 65_557);
  let eocd = -1;
  for (let i = b.length - 22; i >= from; i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff || p >= b.length) return null;
  const out: ZipEntry[] = [];
  for (let n = 0; n < count && n < 5_000; n++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24);
    const nlen = b.readUInt16LE(p + 28), xlen = b.readUInt16LE(p + 30), clen = b.readUInt16LE(p + 32), offset = b.readUInt32LE(p + 42);
    out.push({ name: b.subarray(p + 46, p + 46 + nlen).toString('utf8'), method, csize, usize, offset });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

/** One file inside the zip, unpacked (at most 60 MB out, so a zip bomb cannot fill memory). Null when unreadable. */
export function zipRead(b: Buffer, entries: ZipEntry[], name: string): Buffer | null {
  const e = entries.find((x) => x.name === name);
  if (!e || e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) return null;
  const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
  const data = b.subarray(start, start + e.csize);
  try {
    if (e.method === 0) return Buffer.from(data);
    if (e.method === 8) return inflateRawSync(data, { maxOutputLength: ZIP_MAX_OUT });
  } catch { return null; }
  return null;
}

/** docx / xlsx by the zip's own parts. Pure. */
export function zipKind(b: Buffer): 'docx' | 'xlsx' | null {
  const es = zipEntries(b);
  if (!es) return null;
  const names = new Set(es.map((e) => e.name));
  if (!names.has('[Content_Types].xml')) return null;
  if (names.has('word/document.xml')) return 'docx';
  if (names.has('xl/workbook.xml')) return 'xlsx';
  return null;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s: string) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
  if (e[0] === '#') { const c = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(c) && c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; }
  return ENT[e] ?? m;
});

/** The text of a Word document (paragraphs, tabs, line breaks). Null when unreadable. */
export function docxText(b: Buffer): string | null {
  const es = zipEntries(b); if (!es) return null;
  const xml = zipRead(b, es, 'word/document.xml'); if (!xml) return null;
  const s = xml.toString('utf8')
    .replace(/<w:tab\/>/g, '\t').replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n').replace(/<\/w:tr>/g, '\n').replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return unxml(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const colIndex = (ref: string) => { const l = /^[A-Z]+/.exec(ref)?.[0] ?? 'A'; let n = 0; for (const ch of l) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** A spreadsheet as CSV, one block per sheet (at most 2,000 rows a sheet). Null when unreadable. */
export function xlsxText(b: Buffer, maxRows = 2_000): string | null {
  const es = zipEntries(b); if (!es) return null;
  const wb = zipRead(b, es, 'xl/workbook.xml'); if (!wb) return null;
  const shared: string[] = [];
  const ss = zipRead(b, es, 'xl/sharedStrings.xml');
  if (ss) for (const m of ss.toString('utf8').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(unxml([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const names = [...wb.toString('utf8').matchAll(/<sheet\b[^>]*\bname="([^"]*)"[^>]*\br:id="([^"]*)"/g)].map((m) => ({ name: unxml(m[1]), rid: m[2] }));
  const rels = zipRead(b, es, 'xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const target = (rid: string) => { const m = new RegExp(`<Relationship\\b[^>]*\\bId="${rid.replace(/[^\w-]/g, '')}"[^>]*\\bTarget="([^"]+)"`).exec(rels) ?? new RegExp(`<Relationship\\b[^>]*\\bTarget="([^"]+)"[^>]*\\bId="${rid.replace(/[^\w-]/g, '')}"`).exec(rels); return m ? (m[1].startsWith('/') ? m[1].slice(1) : `xl/${m[1]}`) : null; };
  const sheets = names.length ? names.map((n) => ({ name: n.name, file: target(n.rid) })) : es.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name)).map((e, i) => ({ name: `Sheet${i + 1}`, file: e.name }));
  const out: string[] = [];
  for (const sh of sheets) {
    const x = sh.file ? zipRead(b, es, sh.file) : null;
    if (!x) continue;
    const lines: string[] = [];
    let rows = 0;
    for (const r of x.toString('utf8').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (++rows > maxRows) { lines.push(`(… more rows not read: at most ${maxRows} per sheet)`); break; }
      const cells: string[] = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]; const body = c[2] ?? '';
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? '';
        const t = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? '';
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        let text = '';
        if (t === 's' && v !== undefined) text = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') text = unxml([...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));
        else if (t === 'b') text = v === '1' ? 'TRUE' : 'FALSE';
        else if (v !== undefined) text = unxml(v);
        const i = ref ? colIndex(ref) : cells.length;
        if (i > 500) continue;
        while (cells.length < i) cells.push('');
        cells[i] = csvCell(text);
      }
      lines.push(cells.join(','));
    }
    out.push(`## Sheet: ${sh.name}\n${lines.join('\n')}`);
  }
  return out.join('\n\n').trim();
}

/** PDF pages, counted from the page objects; null when the file hides them (compressed object streams). Pure. */
export function pdfPages(b: Buffer): number | null {
  const s = b.toString('latin1');
  const n = (s.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
  if (n > 0) return n;
  const counts = [...s.matchAll(/\/Count\s+(\d{1,5})/g)].map((m) => Number(m[1]));
  return counts.length ? Math.max(...counts) : null;
}

// ---------- Storage ----------

function filesDir(cfg: Pick<Config, 'hqChatFilesDir'>): string {
  const d = path.resolve(cfg.hqChatFilesDir);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
const keyPath = (cfg: Pick<Config, 'hqChatFilesDir'>, key: string) => {
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error('bad storage key');
  return path.join(filesDir(cfg), key);
};

/** Write the bytes (to a temp file, then renamed) and the row. */
export async function storeFile(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, f: { name: string; mime: string; kind: FileKind; bytes: Buffer; direction: 'in' | 'out'; uploader: string; userId: number | null; threadId?: number | null; messageId?: number | null }): Promise<ChatFile> {
  const key = randomBytes(16).toString('hex');
  const file = keyPath(cfg, key);
  const tmp = `${file}.part`;
  await fs.promises.writeFile(tmp, f.bytes, { mode: 0o600 });
  await fs.promises.rename(tmp, file);
  const sha = createHash('sha256').update(f.bytes).digest('hex');
  try {
    const r = await db.query(`INSERT INTO hq_chat_files (thread_id, message_id, user_id, uploader, direction, name, mime, kind, size, sha256, storage_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, created_at`,
    [f.threadId ?? null, f.messageId ?? null, f.userId, f.uploader, f.direction, f.name, f.mime, f.kind, f.bytes.length, sha, key]);
    return { id: Number(r.rows[0].id), name: f.name, mime: f.mime, kind: f.kind, size: f.bytes.length, direction: f.direction, uploader: f.uploader, created: new Date(r.rows[0].created_at).toISOString() };
  } catch (e) { await fs.promises.rm(file, { force: true }); throw e; }
}

export async function readBytes(cfg: Pick<Config, 'hqChatFilesDir'>, key: string): Promise<Buffer | null> {
  try { return await fs.promises.readFile(keyPath(cfg, key)); } catch { return null; }
}

/** Uploads never sent within a day: removed (row and bytes). */
export async function cleanPending(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, now = new Date()): Promise<number> {
  const r = await db.query(`DELETE FROM hq_chat_files WHERE message_id IS NULL AND direction='in' AND created_at < $1::timestamptz - interval '1 day' RETURNING storage_key`, [now]);
  for (const x of r.rows) await fs.promises.rm(keyPath(cfg, x.storage_key), { force: true }).catch(() => undefined);
  return r.rowCount ?? 0;
}

const rowFile = (x: any): ChatFile => ({ id: Number(x.id), name: x.name, mime: x.mime, kind: x.kind, size: Number(x.size), direction: x.direction, uploader: x.uploader, created: new Date(x.created_at).toISOString() });

/** The files on these messages (for the thread view). */
export async function filesForMessages(db: Db, ids: number[]): Promise<Map<number, ChatFile[]>> {
  const out = new Map<number, ChatFile[]>();
  if (!ids.length) return out;
  const r = await db.query(`SELECT id, message_id, name, mime, kind, size, direction, uploader, created_at FROM hq_chat_files WHERE message_id = ANY($1::bigint[]) ORDER BY id`, [ids]);
  for (const x of r.rows) { const k = Number(x.message_id); out.set(k, [...(out.get(k) ?? []), rowFile(x)]); }
  return out;
}

/**
 * The files a message will carry: this person's own uploads, not sent yet, at most HQ_CHAT_FILES_PER_MESSAGE.
 * Answers the rows, or an error for the chat.
 */
export async function claimable(db: Db, cfg: FilesCfg, user: HqUser, raw: unknown): Promise<{ ids: number[] } | { status: number; error: string }> {
  if (raw === undefined || raw === null) return { ids: [] };
  if (!Array.isArray(raw)) return { status: 400, error: 'files must be a list of file ids' };
  const ids = [...new Set(raw.map((x) => Number(x)))];
  if (!ids.length) return { ids: [] };
  if (user.role !== 'owner') return { status: 403, error: 'Only the owner can attach files in HQ chat.' };
  if (ids.some((x) => !Number.isInteger(x) || x <= 0)) return { status: 400, error: 'files must be a list of file ids' };
  if (ids.length > cfg.hqChatFilesPerMessage) return { status: 400, error: `At most ${cfg.hqChatFilesPerMessage} files per message.` };
  const r = await db.query(`SELECT id FROM hq_chat_files WHERE id = ANY($1::bigint[]) AND user_id=$2 AND direction='in' AND message_id IS NULL`, [ids, user.id]);
  if (r.rows.length !== ids.length) return { status: 400, error: 'A file is missing or was already sent. Attach it again.' };
  return { ids };
}

/** Put the uploads on the message they were sent with. */
export async function attachToMessage(db: Db, ids: number[], threadId: number, messageId: number): Promise<void> {
  if (!ids.length) return;
  await db.query(`UPDATE hq_chat_files SET thread_id=$2, message_id=$3 WHERE id = ANY($1::bigint[]) AND message_id IS NULL`, [ids, threadId, messageId]);
}

// ---------- What the agent is given ----------

type Block = Anthropic.Beta.BetaContentBlockParam;
export interface ModelFiles { blocks: Block[]; notes: string[]; read: string[] }

/**
 * The files of one or more chat messages as content blocks for the model, within the per-turn bounds:
 * images (≤ 5 MB each, the API's limit) and PDFs (pages ≤ HQ_CHAT_PDF_MAX_PAGES) count toward
 * HQ_CHAT_FILES_MODEL_MAX_MB together; text read from docx / xlsx / csv / txt / md is cut at
 * HQ_CHAT_FILE_TEXT_MAX characters per file. A file over a bound is not read: a note says so (to the
 * agent, and in the chat).
 */
export async function modelBlocks(db: Db, cfg: FilesCfg, messageIds: number[], budget = { bytes: cfg.hqChatFilesModelMaxBytes, pages: cfg.hqChatPdfMaxPages, chars: cfg.hqChatFileTextMax * 3 }): Promise<Map<number, ModelFiles>> {
  const out = new Map<number, ModelFiles>();
  if (!messageIds.length) return out;
  const r = await db.query(`SELECT id, message_id, name, mime, kind, size, storage_key FROM hq_chat_files WHERE message_id = ANY($1::bigint[]) AND direction='in' ORDER BY message_id DESC, id`, [messageIds]);
  // Newest message first, so the files just sent get the budget before older ones.
  for (const x of r.rows) {
    const mid = Number(x.message_id);
    const m = out.get(mid) ?? { blocks: [], notes: [], read: [] };
    out.set(mid, m);
    const name = String(x.name);
    const skip = (why: string) => { m.notes.push(`${name}: ${why}`); m.blocks.push({ type: 'text', text: `[Attached file "${name}" was NOT given to you: ${why}. Tell the owner you could not read it.]` }); };
    const bytes = await readBytes(cfg, x.storage_key);
    if (!bytes) { skip('the file is missing on the server'); continue; }
    if (x.kind === 'image') {
      const media = String(x.mime);
      if (bytes.length > 5 * 1024 * 1024) { skip(`the image is ${mb(bytes.length)}, over the 5 MB an agent can look at; send a smaller photo`); continue; }
      if (bytes.length > budget.bytes) { skip(`it would pass the ${mb(cfg.hqChatFilesModelMaxBytes)} of images and PDFs an agent reads per message`); continue; }
      budget.bytes -= bytes.length;
      m.blocks.push({ type: 'text', text: `[Attached image: "${name}"]` });
      m.blocks.push({ type: 'image', source: { type: 'base64', media_type: media as 'image/png', data: bytes.toString('base64') } });
      m.read.push(name);
    } else if (x.kind === 'pdf') {
      const pages = pdfPages(bytes);
      if (bytes.length > budget.bytes) { skip(`it is ${mb(bytes.length)}; an agent reads at most ${mb(cfg.hqChatFilesModelMaxBytes)} of images and PDFs per message`); continue; }
      if (pages !== null && pages > budget.pages) { skip(`it has ${pages} pages; an agent reads at most ${cfg.hqChatPdfMaxPages} PDF pages per message`); continue; }
      budget.bytes -= bytes.length; if (pages) budget.pages -= pages;
      m.blocks.push({ type: 'document', title: name.slice(0, 200), source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } } as Block);
      m.read.push(name);
    } else {
      const text = x.kind === 'docx' ? docxText(bytes) : x.kind === 'xlsx' ? xlsxText(bytes) : bytes.toString('utf8');
      if (text === null) { skip(`the ${x.kind} file could not be read (damaged, password-protected or an unusual format)`); continue; }
      if (budget.chars <= 0) { skip('the text of the earlier files already used this message\'s reading limit'); continue; }
      const cap = Math.min(cfg.hqChatFileTextMax, budget.chars);
      const cut = text.length > cap;
      const body = cut ? text.slice(0, cap) : text;
      budget.chars -= body.length;
      if (cut) m.notes.push(`${name}: only the first ${cap.toLocaleString('en-US')} characters were read`);
      m.blocks.push({ type: 'document', title: name.slice(0, 200), source: { type: 'text', media_type: 'text/plain', data: `${body || '(empty)'}${cut ? `\n\n[… cut: only the first ${cap} characters of ${text.length} were read]` : ''}` } } as Block);
      m.read.push(name);
    }
  }
  return out;
}

// ---------- Files the agent sends back ----------

export const AGENT_FILE = { perAnswer: 3, maxChars: 200_000 } as const;
const OUT_FORMATS: Record<string, { kind: FileKind; mime: string }> = { csv: EXT.csv, md: EXT.md, txt: EXT.txt, pdf: EXT.pdf };

export const ATTACH_TOOL = {
  name: 'attach_file',
  description: 'Attach a file to your answer in this HQ chat, for the owner to open or download (e.g. a client report as PDF, a table as CSV). Formats: csv, md, txt, pdf (a simple text report made from Markdown-like text: # title, ## heading, - bullet lines). The file only appears in this chat: it is never emailed, posted or shared anywhere else.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'File name without extension, e.g. "GMG November report"' },
      format: { type: 'string', enum: ['csv', 'md', 'txt', 'pdf'] },
      content: { type: 'string', description: 'The whole file content (for pdf: the report text, Markdown-like).' },
    },
    required: ['name', 'format', 'content'], additionalProperties: false,
  },
} as const;

/** Make and store one agent file (not on a message yet). */
export async function agentFile(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, agent: string, user: HqUser, threadId: number, input: any): Promise<ChatFile> {
  const format = String(input?.format ?? '').toLowerCase();
  const kind = OUT_FORMATS[format];
  if (!kind) throw new Error('format must be csv, md, txt or pdf');
  const content = String(input?.content ?? '');
  if (!content.trim()) throw new Error('the file has no content');
  if (content.length > AGENT_FILE.maxChars) throw new Error(`at most ${AGENT_FILE.maxChars} characters per file`);
  const base = cleanName(String(input?.name ?? '').replace(/\.(csv|md|txt|pdf)$/i, '')) || `${agent} file`;
  const name = cleanName(`${base}.${format}`);
  const bytes = format === 'pdf' ? textPdf(content, base) : Buffer.from(content, 'utf8');
  return storeFile(db, cfg, { name, mime: kind.mime, kind: kind.kind, bytes, direction: 'out', uploader: agent, userId: user.id, threadId });
}

// ---------- A simple text PDF (no dependency) ----------

// Helvetica advance widths (1/1000 em) for ASCII 32..126 (Adobe's standard metrics).
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const WIN: Record<string, number> = { '€': 0x80, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };
/** Text → WinAnsi bytes (what the standard PDF fonts can show); anything else becomes "?". */
function winAnsi(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c >= 32 && c <= 126) out.push(c);
    else if (WIN[ch]) out.push(WIN[ch]);
    else if (c >= 0xa0 && c <= 0xff) out.push(c);
    else if (c === 9) out.push(32, 32, 32, 32);
    else out.push(63);
  }
  return out;
}
const widthOf = (bytes: number[], size: number, mono: boolean, bold: boolean) => bytes.reduce((w, c) => w + (mono ? 600 : (c >= 32 && c <= 126 ? HELV[c - 32] : 556) * (bold ? 1.06 : 1)), 0) * size / 1000;

/**
 * A plain report PDF from Markdown-like text: "# " title, "## " / "### " headings, "- " / "* " bullets,
 * ``` blocks and table lines ("|") in a fixed-width font, **bold** markers dropped. Letter size,
 * lines wrapped to the page, at most 200 pages. Pure.
 */
export function textPdf(text: string, title = 'Report'): Buffer {
  const W = 612, H = 792, M = 54, maxW = W - 2 * M;
  type Line = { bytes: number[]; size: number; font: 'F1' | 'F2' | 'F3'; indent: number; gap: number };
  const lines: Line[] = [];
  const push = (raw: string, size: number, font: Line['font'], indent = 0, gap = 0, hang = 0) => {
    const mono = font === 'F3', bold = font === 'F2';
    const out: string[] = []; let cur = '';
    const fits = (t: string) => widthOf(winAnsi(t), size, mono, bold) <= maxW - indent - (out.length ? hang : 0);
    for (const tok of raw.split(/(\s+)/).filter(Boolean)) {
      if (/^\s+$/.test(tok)) { if (cur || mono) cur += mono ? tok : ' '; continue; }
      if (fits(cur + tok)) { cur += tok; continue; }
      if (cur.trim()) { out.push(cur.trimEnd()); cur = ''; }
      // A single word longer than the line is cut.
      let w = tok;
      while (w.length > 1 && !fits(w)) { let k = w.length - 1; while (k > 1 && !fits(w.slice(0, k))) k--; out.push(w.slice(0, k)); w = w.slice(k); }
      cur = w;
    }
    if (cur.trim() || !out.length) out.push(cur.trimEnd());
    out.forEach((t, i) => lines.push({ bytes: winAnsi(t), size, font, indent: indent + (i ? hang : 0), gap: i ? 0 : gap }));
  };
  let code = false;
  const strip = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1');
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(raw)) { code = !code; continue; }
    if (code || /^\s*\|/.test(raw)) { push(raw.replace(/\s+$/, '') || ' ', 8.5, 'F3'); continue; }
    const line = raw.trimEnd();
    if (!line.trim()) { lines.push({ bytes: [], size: 6, font: 'F1', indent: 0, gap: 0 }); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^#\s+(.*)$/.exec(line))) push(strip(m[1]), 18, 'F2', 0, 6);
    else if ((m = /^##\s+(.*)$/.exec(line))) push(strip(m[1]), 13.5, 'F2', 0, 8);
    else if ((m = /^#{3,6}\s+(.*)$/.exec(line))) push(strip(m[1]), 11.5, 'F2', 0, 6);
    else if ((m = /^(\s*)[-*•]\s+(.*)$/.exec(line))) push(`• ${strip(m[2])}`, 10.5, 'F1', 10 + Math.min(4, Math.floor(m[1].length / 2)) * 12, 0, 9);
    else if ((m = /^(\s*)(\d{1,3}[.)])\s+(.*)$/.exec(line))) push(`${m[2]} ${strip(m[3])}`, 10.5, 'F1', 10 + Math.min(4, Math.floor(m[1].length / 2)) * 12, 0, 14);
    else push(strip(line), 10.5, 'F1');
  }
  // Lay out the lines on pages.
  const pages: string[] = [];
  let ops: string[] = []; let y = H - M;
  const newPage = () => { if (ops.length) pages.push(ops.join('\n')); ops = []; y = H - M; };
  for (const l of lines) {
    const lead = l.size * 1.35 + l.gap;
    if (y - lead < M) { newPage(); if (pages.length >= 200) break; }
    y -= lead;
    if (l.bytes.length) ops.push(`BT /${l.font} ${l.size} Tf ${(M + l.indent).toFixed(2)} ${y.toFixed(2)} Td <${Buffer.from(l.bytes).toString('hex')}> Tj ET`);
  }
  if (ops.length || !pages.length) pages.push(ops.join('\n'));
  // Objects: 1 catalog, 2 pages, 3-5 fonts, 6 info, then per page: page + content.
  const objs: (string | Buffer)[] = [];
  const kids = pages.map((_, i) => `${7 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  objs.push(`<< /Title <${Buffer.from([0xfe, 0xff, ...Buffer.from(title.slice(0, 120), 'utf16le').swap16()]).toString('hex')}> /Producer (Dulcy HQ) >>`);
  pages.forEach((c, i) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${8 + i * 2} 0 R >>`);
    const body = Buffer.from(c, 'latin1');
    objs.push(Buffer.concat([Buffer.from(`<< /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]));
  });
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let off = parts[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(off);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), typeof o === 'string' ? Buffer.from(o, 'latin1') : o, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(b); off += b.length;
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${off}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

// ---------- HTTP: upload, remove, download ----------

/** The raw body, at most `max` bytes (null = too large; the rest is drained). */
export async function readRaw(req: http.IncomingMessage, max: number): Promise<Buffer | null> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) { req.resume(); return null; }
  const chunks: Buffer[] = []; let size = 0; let over = false;
  for await (const c of req) {
    if (over) continue;
    size += (c as Buffer).length;
    if (size > max) { over = true; chunks.length = 0; continue; }
    chunks.push(c as Buffer);
  }
  return over ? null : Buffer.concat(chunks);
}

export const UPLOADS_PER_HOUR = 60;

/** POST /hq/api/chat/files?name=…: one upload (owner only, checked by the caller). */
export async function uploadFile(db: Db, cfg: FilesCfg, user: HqUser, req: http.IncomingMessage, rawName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const n = Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_files WHERE user_id=$1 AND direction='in' AND created_at > now() - interval '1 hour'`, [user.id])).rows[0].n);
  if (n >= UPLOADS_PER_HOUR) { req.resume(); return { status: 429, body: { error: `At most ${UPLOADS_PER_HOUR} files an hour. Try again later.` } }; }
  const bytes = await readRaw(req, cfg.hqChatFileMaxBytes);
  const name = cleanName(rawName);
  if (bytes === null) return { status: 413, body: { error: `${name || 'The file'} is over the ${mb(cfg.hqChatFileMaxBytes)} limit per file.` } };
  const c = checkUpload(rawName, bytes, cfg.hqChatFileMaxBytes);
  if ('error' in c) return { status: c.status, body: { error: c.error } };
  await cleanPending(db, cfg).catch(() => 0);
  const f = await storeFile(db, cfg, { name: c.name, mime: c.mime, kind: c.kind, bytes, direction: 'in', uploader: user.name, userId: user.id });
  return { status: 200, body: { file: f } };
}

/** Remove one of your own uploads that was not sent yet (the × on its chip). */
export async function removePending(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, user: HqUser, id: number): Promise<boolean> {
  const r = await db.query(`DELETE FROM hq_chat_files WHERE id=$1 AND user_id=$2 AND direction='in' AND message_id IS NULL RETURNING storage_key`, [id, user.id]);
  for (const x of r.rows) await fs.promises.rm(keyPath(cfg, x.storage_key), { force: true }).catch(() => undefined);
  return (r.rowCount ?? 0) > 0;
}

const INLINE_OK = new Set<FileKind>(['image', 'pdf', 'txt', 'md', 'csv']);
/** "Q4 – report.pdf" → a Content-Disposition both old and new browsers read. Pure. */
export function disposition(kind: 'inline' | 'attachment', name: string): string {
  const plain = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** GET /hq/api/chat/files/<id>[?inline=1]: the bytes, owner only (checked by the caller). */
export async function serveFile(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, id: number, inline: boolean, res: http.ServerResponse, headers: Record<string, string>): Promise<boolean> {
  const x = (await db.query(`SELECT name, mime, kind, size, storage_key FROM hq_chat_files WHERE id=$1`, [id])).rows[0];
  if (!x) return false;
  const bytes = await readBytes(cfg, x.storage_key);
  if (!bytes) return false;
  const asInline = inline && INLINE_OK.has(x.kind);
  // Text is shown as plain text (never rendered as a page); nothing in a file can run in HQ.
  const type = asInline && (x.kind === 'md' || x.kind === 'csv') ? 'text/plain; charset=utf-8' : x.mime;
  res.writeHead(200, {
    ...headers,
    'content-type': type, 'content-length': String(bytes.length),
    'content-disposition': disposition(asInline ? 'inline' : 'attachment', x.name),
    'cache-control': 'private, max-age=3600',
    // Browsers' own PDF viewers can be blocked by default-src 'none' (object-src), so a PDF gets only the frame rule.
    'content-security-policy': x.kind === 'pdf' ? "frame-ancestors 'self'" : "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'",
    'x-frame-options': 'SAMEORIGIN',
  });
  res.end(bytes);
  return true;
}
