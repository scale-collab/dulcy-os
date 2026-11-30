// Documents from the client (Alex, 2026-11-30): "everything every client shares with us should be held… so we
// don't lose it, and the agents can learn from it."
//   - A client uploads from the portal (Account → Documents): PDF, Word (.docx), Excel (.xlsx), CSV, TXT,
//     Markdown and images (PNG, JPG, WebP, GIF); at most 20 MB each, 30 an hour. The content is sniffed
//     (chatFiles.checkUpload): a file whose content is not what its name says is refused.
//   - Kept on the HQ server, per client (the client's main Workspace IDs record), never deleted by HQ.
//   - The client sees its own uploads; HQ shows them on the client's page ("Documents from the client",
//     owner and members); the agents (Atlas's plan, Scribe's copy) read the text of the readable ones as
//     client facts (clientDocsText).
// Nothing here is ever served to another client: every read is cut to the session's client.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import { checkUpload, cleanName, disposition, docxText, mb, readRaw, xlsxText, type FileKind } from './chatFiles.js';

export const DOC_MAX_BYTES = 20 * 1024 * 1024;
export const DOCS_PER_HOUR = 30;
/** Characters of client documents an agent reads in one go (newest first). */
export const DOCS_AGENT_CHARS = 24_000;

export interface ClientDoc { key: string; name: string; kind: FileKind; size: number; by: string; created: string }

function docsDir(cfg: Pick<Config, 'hqChatFilesDir'>): string {
  const d = path.join(path.resolve(cfg.hqChatFilesDir), 'client-docs');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
const keyPath = (cfg: Pick<Config, 'hqChatFilesDir'>, key: string) => {
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error('bad storage key');
  return path.join(docsDir(cfg), key);
};
const row = (x: any): ClientDoc => ({ key: String(x.pub_key), name: String(x.name), kind: x.kind as FileKind, size: Number(x.size), by: String(x.uploader), created: new Date(x.created_at).toISOString() });

/** POST /hq/api/portal/files?name=…: one upload by a client login, for its own client. */
export async function uploadClientDoc(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, user: HqUser, req: http.IncomingMessage, rawName: string): Promise<{ status: number; body: Record<string, unknown> }> {
  if (user.role !== 'client' || !user.clientRec) { req.resume(); return { status: 403, body: { error: 'The portal is for client logins.' } }; }
  const n = Number((await db.query(`SELECT count(*)::int AS n FROM hq_client_docs WHERE user_id=$1 AND created_at > now() - interval '1 hour'`, [user.id])).rows[0].n);
  if (n >= DOCS_PER_HOUR) { req.resume(); return { status: 429, body: { error: `At most ${DOCS_PER_HOUR} files an hour. Try again later.` } }; }
  const bytes = await readRaw(req, DOC_MAX_BYTES);
  const name = cleanName(rawName);
  if (bytes === null) return { status: 413, body: { error: `${name || 'The file'} is over the ${mb(DOC_MAX_BYTES)} limit per file.` } };
  const c = checkUpload(rawName, bytes, DOC_MAX_BYTES);
  if ('error' in c) return { status: c.status, body: { error: c.error.replace('cannot be attached', 'cannot be uploaded') } };
  const storage = randomBytes(16).toString('hex');
  const file = keyPath(cfg, storage);
  await fs.promises.writeFile(`${file}.part`, bytes, { mode: 0o600 });
  await fs.promises.rename(`${file}.part`, file);
  try {
    const r = await db.query(`INSERT INTO hq_client_docs (client_rec, user_id, uploader, name, mime, kind, size, sha256, storage_key, pub_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING pub_key, name, kind, size, uploader, created_at`,
    [user.clientRec, user.id, user.name || user.email, c.name, c.mime, c.kind, bytes.length, createHash('sha256').update(bytes).digest('hex'), storage, randomBytes(9).toString('base64url')]);
    return { status: 200, body: { doc: row(r.rows[0]) } };
  } catch (e) { await fs.promises.rm(file, { force: true }); throw e; }
}

/** One client's uploads, newest first (the caller decides which client: the session's, or HQ's client page). */
export async function listClientDocs(db: Db, clientRecs: string[], limit = 200): Promise<ClientDoc[]> {
  if (!clientRecs.length) return [];
  const r = await db.query(`SELECT pub_key, name, kind, size, uploader, created_at FROM hq_client_docs WHERE client_rec = ANY($1) ORDER BY id DESC LIMIT $2`, [clientRecs, limit]);
  return r.rows.map(row);
}

/** Download one document; only when it belongs to one of these client records. */
export async function serveClientDoc(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, clientRecs: string[], key: string, res: http.ServerResponse, headers: Record<string, string>): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{12}$/.test(key) || !clientRecs.length) return false;
  const x = (await db.query(`SELECT name, mime, storage_key FROM hq_client_docs WHERE pub_key=$1 AND client_rec = ANY($2)`, [key, clientRecs])).rows[0];
  if (!x) return false;
  let bytes: Buffer;
  try { bytes = await fs.promises.readFile(keyPath(cfg, x.storage_key)); } catch { return false; }
  // Always a download: nothing in a client's file can run on the portal or in HQ.
  res.writeHead(200, { ...headers, 'content-type': x.mime, 'content-length': String(bytes.length), 'content-disposition': disposition('attachment', x.name), 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'" });
  res.end(bytes);
  return true;
}

/**
 * What the agents read: the client's documents, newest first, as text (Word, Excel, CSV, TXT, Markdown);
 * PDFs and images are listed by name (not read here). '' when there are none. Client facts, from the client.
 */
export async function clientDocsText(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, clientRecs: string[], maxChars = DOCS_AGENT_CHARS): Promise<string> {
  if (!clientRecs.length) return '';
  const rows = (await db.query(`SELECT name, kind, storage_key, created_at FROM hq_client_docs WHERE client_rec = ANY($1) ORDER BY id DESC LIMIT 50`, [clientRecs])).rows;
  if (!rows.length) return '';
  const out: string[] = []; let left = maxChars;
  for (const x of rows) {
    const day = new Date(x.created_at).toISOString().slice(0, 10);
    let text: string | null = null;
    if (['docx', 'xlsx', 'csv', 'txt', 'md'].includes(x.kind) && left > 200) {
      const b = await fs.promises.readFile(keyPath(cfg, x.storage_key)).catch(() => null);
      if (b) text = x.kind === 'docx' ? docxText(b) : x.kind === 'xlsx' ? xlsxText(b) : b.toString('utf8');
    }
    if (text) { const t = text.slice(0, left); left -= t.length; out.push(`## ${x.name} (from the client, ${day})\n${t}${t.length < text.length ? '\n[cut]' : ''}`); }
    else out.push(`## ${x.name} (from the client, ${day}): ${x.kind === 'pdf' ? 'a PDF' : x.kind === 'image' ? 'an image' : 'a file'}, not read as text here`);
  }
  return out.join('\n\n');
}
