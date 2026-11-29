// HQ Chat files (Alex 2026-11-29): attach documents, photos and PDFs to a chat message, and agents send files
// back (e.g. a client report). Owner only; files stay in HQ. Never calls a real service: the model is a fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { hashPassword, upsertUser } from '../src/hq/auth.js';
import { filesGuide, type ChatModel } from '../src/hq/chat.js';
import { checkUpload, cleanPending, docxText, HEIC_REFUSED, pdfPages, sniffBinary, textPdf, xlsxText, zipKind } from '../src/hq/chatFiles.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const JOSH_PW = 'josh long password 1';
const CLIENT_PW = 'client long password 1';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let filesDir: string;

// ---------- Fixtures ----------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR fake image bytes')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JFIF fake')]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
/** A tiny zip (stored or deflated entries; the reader does not check CRCs). */
function zip(files: Record<string, string>, deflate = true): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8'); const data = deflate ? deflateRawSync(raw) : raw; const nb = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); central.push(ch, nb); off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const CT = '<?xml version="1.0"?><Types/>';
const DOCX = zip({ '[Content_Types].xml': CT, 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Brand guide for GMG</w:t></w:r></w:p><w:p><w:r><w:t>Tone: plain &amp; direct</w:t><w:tab/><w:t>no hype</w:t></w:r></w:p></w:body></w:document>' });
const XLSX = zip({
  '[Content_Types].xml': CT,
  'xl/workbook.xml': '<workbook><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Company</t></si><si><t>Meetings</t></si><si><t>Acme, Inc</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>7</v></c></row></sheetData></worksheet>',
}, false);
const PDF3 = textPdf(Array.from({ length: 180 }, (_, i) => `Line ${i + 1} of the report`).join('\n'), 'Three pages');
const PDF1 = textPdf('# November report\n\n- 12 meetings booked\n- Bounce 1.2%', 'One page');

// ---------- Pure ----------
test('chat files (pure): the type comes from the content; a mismatch, HEIC, an unknown type or too big is refused', () => {
  const MB = 1024 * 1024;
  assert.deepEqual(checkUpload('photo.PNG', PNG, MB), { name: 'photo.PNG', kind: 'image', mime: 'image/png' });
  assert.equal((checkUpload('IMG_1.jpeg', JPG, MB) as any).mime, 'image/jpeg');
  assert.equal((checkUpload('report.pdf', PDF1, MB) as any).kind, 'pdf');
  assert.equal((checkUpload('guide.docx', DOCX, MB) as any).kind, 'docx');
  assert.equal((checkUpload('leads.xlsx', XLSX, MB) as any).kind, 'xlsx');
  assert.equal((checkUpload('leads.csv', Buffer.from('a,b\n1,2\n'), MB) as any).mime, 'text/csv; charset=utf-8');
  assert.equal((checkUpload('notes.md', Buffer.from('# Hi ✅'), MB) as any).kind, 'md');
  // Sniffed mismatch: the extension lies.
  const png = checkUpload('invoice.pdf', PNG, MB) as any;
  assert.equal(png.status, 415); assert.match(png.error, /says \.pdf but its content is a PNG image/);
  assert.equal((checkUpload('fake.png', JPG, MB) as any).status, 415);
  assert.equal((checkUpload('guide.docx', XLSX, MB) as any).status, 415, 'a spreadsheet named .docx');
  assert.equal((checkUpload('notes.txt', Buffer.from([0x41, 0x00, 0x42]), MB) as any).status, 415, 'binary named .txt');
  assert.equal((checkUpload('page.txt', PDF1, MB) as any).status, 415);
  // HEIC and unknown types.
  assert.deepEqual(checkUpload('IMG_2.HEIC', HEIC, MB), { status: 415, error: HEIC_REFUSED });
  assert.deepEqual(checkUpload('IMG_2.jpg', HEIC, MB), { status: 415, error: HEIC_REFUSED }, 'a HEIC renamed .jpg is still HEIC');
  assert.match((checkUpload('run.exe', Buffer.from('MZ'), MB) as any).error, /\.exe files cannot be attached/);
  assert.match((checkUpload('page.html', Buffer.from('<script>'), MB) as any).error, /\.html files cannot be attached/);
  assert.match((checkUpload('noext', PNG, MB) as any).error, /name with its extension/);
  // Size and names.
  assert.equal((checkUpload('big.png', Buffer.concat([PNG, Buffer.alloc(MB)]), MB) as any).status, 413);
  assert.equal((checkUpload('../../etc/passwd.txt', Buffer.from('x'), MB) as any).name, 'passwd.txt', 'no path in a name');
  assert.equal(sniffBinary(HEIC)?.kind, 'heic');
  assert.equal(zipKind(DOCX), 'docx'); assert.equal(zipKind(XLSX), 'xlsx'); assert.equal(zipKind(zip({ 'a.txt': 'x' })), null);
});

test('chat files (pure): Word and Excel text is read server-side; the PDF report is a real multi-page PDF', () => {
  assert.equal(docxText(DOCX), 'Brand guide for GMG\nTone: plain & direct\tno hype');
  assert.equal(xlsxText(XLSX), '## Sheet: Leads\nCompany,Meetings\n"Acme, Inc",,7');
  assert.equal(docxText(Buffer.from('not a zip')), null);
  assert.match(PDF3.subarray(0, 8).toString('latin1'), /^%PDF-1\.4/);
  assert.equal(sniffBinary(PDF3)?.kind, 'pdf');
  assert.equal(pdfPages(PDF1), 1);
  assert.equal(pdfPages(PDF3), 4, '180 lines wrap onto 4 letter pages');
  // The xref offset points at the xref table; every object offset points at its object.
  const s = PDF3.toString('latin1');
  const start = Number(/startxref\n(\d+)/.exec(s)![1]);
  assert.equal(s.slice(start, start + 4), 'xref');
  const offs = [...s.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offs.forEach((o, i) => assert.equal(s.slice(o, o + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`));
  assert.ok(/<4e6f76656d626572207265706f7274>/i.test(PDF1.toString('latin1')), 'the title text is in the page');
});

test('chat files (pure): every chat agent is told files stay in HQ chat', () => {
  for (const g of [filesGuide(true, false), filesGuide(false, false), filesGuide(false, true)]) assert.match(g, /Never send, email, upload, post or share a file .* not to the client portal, not to Slack/);
  assert.match(filesGuide(true, false), /attach_file/);
  assert.doesNotMatch(filesGuide(false, false), /attach_file/);
});

// ---------- HTTP ----------
type Seen = { stable: string[]; messages: any[]; tools: string[] };
let seen: Seen[];
let script: ((round: number) => { content: any[]; stop_reason: string }) | null;
const model: ChatModel = async (stable, _v, messages, tools) => {
  seen.push({ stable, messages: JSON.parse(JSON.stringify(messages)), tools: tools.map((t) => t.name) });
  if (script) return script(seen.length - 1);
  return { content: [{ type: 'text', text: 'Read it. Sources: the attached file' }], stop_reason: 'end_turn' };
};
function cfg(over: Record<string, string> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', HQ_CHAT_FILES_DIR: filesDir, HQ_CHAT_FILE_MAX_MB: '0.5', HQ_CHAT_PDF_MAX_PAGES: '3', ...over } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined };
}
function call(method: string, p: string, opts: { body?: unknown; raw?: Buffer; cookie?: string; contentType?: string } = {}): Promise<{ status: number; body: any; raw: Buffer; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.raw ?? (opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body)));
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = opts.contentType ?? (opts.raw ? 'application/octet-stream' : 'application/json'); headers.origin = `https://${host}`; headers['content-length'] = String(data.length); }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const raw = Buffer.concat(chunks); let body: any = null; try { body = JSON.parse(raw.toString('utf8')); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, raw, headers: res.headers }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login(email: string, password: string) {
  return new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({ email, password });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => {
      res.resume(); resolve(([] as string[]).concat(res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '');
    });
    req.on('error', reject); req.write(body); req.end();
  });
}
const upload = (cookie: string, name: string, bytes: Buffer) => call('POST', `/hq/api/chat/files?name=${encodeURIComponent(name)}`, { raw: bytes, cookie });

let alex = '', josh = '', client = '';
before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqcf-web-'));
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqcf-files-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { chatModel: model, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); fs.rmSync(filesDir, { recursive: true, force: true }); });
beforeEach(async () => {
  seen = []; script = null;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_chat_files RESTART IDENTITY CASCADE');
  for (const f of fs.readdirSync(filesDir)) fs.rmSync(path.join(filesDir, f), { force: true });
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', JOSH_PW, 'Josh');
  await db.query(`INSERT INTO hq_users (email, name, role, password_hash, client_rec) VALUES ('owner@client.com', 'Client', 'client', $1, 'recAAAAAAAAAAAAA1')`, [await hashPassword(CLIENT_PW)]);
  alex = await login('alex@dulcy.io', PW); josh = await login('josh@dulcy.io', JOSH_PW); client = await login('owner@client.com', CLIENT_PW);
});

test('chat files: only the owner uploads and downloads; members, the client portal and no login are refused', { skip }, async () => {
  assert.ok(alex && josh && client, 'three sessions');
  const up = await upload(alex, 'photo.png', PNG);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.deepEqual({ ...up.body.file, id: 0, created: '' }, { id: 0, name: 'photo.png', mime: 'image/png', kind: 'image', size: PNG.length, direction: 'in', uploader: 'Alex', created: '' });
  const id = up.body.file.id;
  // Stored on disk (not under its name) and in the table with its sha256.
  const row = (await db.query(`SELECT sha256, storage_key, user_id FROM hq_chat_files WHERE id=$1`, [id])).rows[0];
  assert.equal(fs.readFileSync(path.join(filesDir, row.storage_key)).equals(PNG), true);
  assert.match(row.sha256, /^[a-f0-9]{64}$/);
  assert.equal((await upload(josh, 'photo.png', PNG)).status, 403, 'member');
  assert.equal((await upload(client, 'photo.png', PNG)).status, 403, 'client portal login');
  assert.equal((await upload('', 'photo.png', PNG)).status, 401, 'no login');
  const lim = await call('GET', '/hq/api/chat/files/limits', { cookie: alex });
  assert.deepEqual([lim.status, lim.body.maxBytes, lim.body.perMessage], [200, 512 * 1024, 5]);
  assert.equal((await call('GET', '/hq/api/chat/files/limits', { cookie: josh })).status, 403);
  // Download: owner only, with Content-Disposition and the sniffed type.
  const dl = await call('GET', `/hq/api/chat/files/${id}`, { cookie: alex });
  assert.equal(dl.status, 200); assert.equal(dl.raw.equals(PNG), true);
  assert.equal(dl.headers['content-type'], 'image/png');
  assert.equal(dl.headers['content-disposition'], `attachment; filename="photo.png"; filename*=UTF-8''photo.png`);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.match(String(dl.headers['content-security-policy']), /default-src 'none'/);
  assert.match(String((await call('GET', `/hq/api/chat/files/${id}?inline=1`, { cookie: alex })).headers['content-disposition']), /^inline;/);
  assert.equal((await call('GET', `/hq/api/chat/files/${id}`, { cookie: josh })).status, 403);
  assert.equal((await call('GET', `/hq/api/chat/files/${id}`, { cookie: client })).status, 403);
  assert.equal((await call('GET', `/hq/api/chat/files/${id}`)).status, 401);
  assert.equal((await call('GET', `/hq/api/chat/files/99999`, { cookie: alex })).status, 404);
  // A member cannot send file ids with a message either.
  assert.equal((await call('POST', '/hq/api/chat', { cookie: josh, body: { agent: 'Ada', message: 'hi', files: [id] } })).status, 403);
  // Remove (the × on a chip) works on your own unsent upload only.
  assert.equal((await call('POST', `/hq/api/chat/files/${id}/remove`, { cookie: josh, body: {} })).status, 403);
  assert.equal((await call('POST', `/hq/api/chat/files/${id}/remove`, { cookie: alex, body: {} })).status, 200);
  assert.equal(fs.existsSync(path.join(filesDir, row.storage_key)), false);
});

test('chat files: limits and sniffed type checks refuse the upload and save nothing', { skip }, async () => {
  const big = await upload(alex, 'big.png', Buffer.concat([PNG, Buffer.alloc(600 * 1024)]));
  assert.equal(big.status, 413); assert.match(big.body.error, /over the 0\.5 MB limit per file/);
  const lie = await upload(alex, 'contract.pdf', PNG);
  assert.equal(lie.status, 415); assert.match(lie.body.error, /says \.pdf but its content is a PNG image/);
  const heic = await upload(alex, 'IMG_0001.HEIC', HEIC);
  assert.equal(heic.status, 415); assert.match(heic.body.error, /HEIC/);
  assert.equal((await upload(alex, 'tool.exe', Buffer.from('MZ'))).status, 415);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_files`)).rows[0].n), 0);
  assert.deepEqual(fs.readdirSync(filesDir), []);
  // At most 5 files per message (HQ_CHAT_FILES_PER_MESSAGE).
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) ids.push((await upload(alex, `n${i}.txt`, Buffer.from(`note ${i}`))).body.file.id);
  const six = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'read these', files: ids } });
  assert.equal(six.status, 400); assert.match(six.body.error, /At most 5 files per message/);
  assert.equal(seen.length, 0, 'the agent was not called');
  // A file can be sent once; an unknown id is refused.
  assert.equal((await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'one', files: [ids[0]] } })).status, 200);
  assert.equal((await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'again', files: [ids[0]] } })).status, 400);
  assert.equal((await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'x', files: [424242] } })).status, 400);
});

test('chat files: the agent gets images and PDFs as native blocks and Word / Excel / CSV as text, with the message', { skip }, async () => {
  const ids = [];
  for (const [n, b] of [['shot.png', PNG], ['report.pdf', PDF1], ['brand.docx', DOCX], ['leads.xlsx', XLSX], ['list.csv', Buffer.from('email,status\na@x.com,ok\n')]] as const) {
    const r = await upload(alex, n, b); assert.equal(r.status, 200, JSON.stringify(r.body)); ids.push(r.body.file.id);
  }
  const r = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Atlas', message: 'What do these say?', files: ids } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.question.files.length, 5);
  const last = seen[0].messages.at(-1);
  assert.equal(last.role, 'user');
  const blocks = last.content as any[];
  const img = blocks.find((b) => b.type === 'image');
  assert.deepEqual(img.source, { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') });
  const docs = blocks.filter((b) => b.type === 'document');
  assert.deepEqual(docs.map((d) => [d.title, d.source.type, d.source.media_type]), [
    ['report.pdf', 'base64', 'application/pdf'], ['brand.docx', 'text', 'text/plain'], ['leads.xlsx', 'text', 'text/plain'], ['list.csv', 'text', 'text/plain'],
  ]);
  assert.equal(docs[0].source.data, PDF1.toString('base64'));
  assert.match(docs[1].source.data, /Brand guide for GMG/);
  assert.match(docs[2].source.data, /"Acme, Inc",,7/);
  assert.deepEqual(blocks.at(-1), { type: 'text', text: 'What do these say?' }, 'the question comes after its files');
  assert.ok(seen[0].tools.includes('attach_file'), 'the owner chat offers attach_file');
  assert.match(seen[0].stable[0], /Files stay in HQ chat/);
  // The thread shows the files on the question; the next question re-sends them (last 3 questions).
  const t = await call('GET', `/hq/api/chat/threads/${r.body.threadId}`, { cookie: alex });
  assert.deepEqual(t.body.thread.messages[0].files.map((f: any) => f.name), ['shot.png', 'report.pdf', 'brand.docx', 'leads.xlsx', 'list.csv']);
  assert.deepEqual(t.body.thread.messages[1].files, []);
  await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Atlas', message: 'And the CSV?', threadId: r.body.threadId } });
  assert.ok((seen[1].messages[0].content as any[]).some((b) => b.type === 'image'), 'still in the history');
  // A member's view of the thread (the owner's chat is not theirs): not found; files never leak.
  assert.equal((await call('GET', `/hq/api/chat/threads/${r.body.threadId}`, { cookie: josh })).status, 404);
  // Files only, no text: allowed; the agent is told the files came without a message.
  const only = await upload(alex, 'a.txt', Buffer.from('just this'));
  const r2 = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: '', files: [only.body.file.id] } });
  assert.equal(r2.status, 200);
  assert.match((seen.at(-1)!.messages.at(-1).content as any[]).at(-1).text, /without a message/);
});

test('chat files: a PDF over the page bound is not read and the chat says so', { skip }, async () => {
  const up = await upload(alex, 'deck.pdf', PDF3);
  assert.equal(up.status, 200);
  const r = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Ada', message: 'Summarise', files: [up.body.file.id] } });
  assert.equal(r.status, 200);
  const blocks = seen[0].messages.at(-1).content as any[];
  assert.equal(blocks.some((b) => b.type === 'document'), false, 'the PDF was not sent');
  assert.match(blocks[0].text, /deck\.pdf" was NOT given to you: it has 4 pages; an agent reads at most 3 PDF pages per message/);
  assert.match(r.body.reply.text, /File not fully read: deck\.pdf: it has 4 pages/);
  assert.deepEqual(r.body.notes, ['deck.pdf: it has 4 pages; an agent reads at most 3 PDF pages per message']);
});

test('chat files: an agent attaches a PDF report to its answer; it shows in the thread and downloads (owner only)', { skip }, async () => {
  script = (round) => round === 0
    ? { content: [{ type: 'text', text: 'Making the report.' }, { type: 'tool_use', id: 'tu1', name: 'attach_file', input: { name: 'GMG November report', format: 'pdf', content: '# GMG November\n\n- 12 meetings booked\n- Bounce 1.2%' } }], stop_reason: 'tool_use' }
    : { content: [{ type: 'text', text: 'Here is the report. Sources: Airtable Campaigns' }], stop_reason: 'end_turn' };
  const r = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Atlas', message: 'Make me the GMG report as a PDF' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reply.files.length, 1);
  const f = r.body.reply.files[0];
  assert.deepEqual([f.name, f.kind, f.direction, f.uploader], ['GMG November report.pdf', 'pdf', 'out', 'Atlas']);
  const t = await call('GET', `/hq/api/chat/threads/${r.body.threadId}`, { cookie: alex });
  assert.deepEqual(t.body.thread.messages[1].files.map((x: any) => x.id), [f.id]);
  const dl = await call('GET', `/hq/api/chat/files/${f.id}`, { cookie: alex });
  assert.equal(dl.status, 200); assert.equal(dl.headers['content-type'], 'application/pdf');
  assert.match(dl.raw.subarray(0, 8).toString('latin1'), /^%PDF-/);
  assert.match(String(dl.headers['content-disposition']), /attachment; filename="GMG November report\.pdf"/);
  assert.equal((await call('GET', `/hq/api/chat/files/${f.id}`, { cookie: josh })).status, 403);
  // A CSV too; at most 3 files per answer; an unknown format is an error to the agent.
  seen = [];
  script = (round) => round === 0
    ? { content: [1, 2, 3, 4].map((i) => ({ type: 'tool_use', id: `t${i}`, name: 'attach_file', input: { name: `t${i}`, format: i === 4 ? 'csv' : i === 2 ? 'exe' : 'csv', content: 'a,b\n1,2' } })), stop_reason: 'tool_use' }
    : { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' };
  const r2 = await call('POST', '/hq/api/chat', { cookie: alex, body: { agent: 'Atlas', message: 'csvs', threadId: r.body.threadId } });
  assert.deepEqual(r2.body.reply.files.map((x: any) => x.name), ['t1.csv', 't3.csv', 't4.csv']);
  assert.match(r2.body.reply.tools[1].note, /format must be csv, md, txt or pdf/);
  // A member's chat never offers attach_file, and a member's answer never carries files.
  seen = []; script = null;
  await call('POST', '/hq/api/chat', { cookie: josh, body: { agent: 'Atlas', message: 'hi' } });
  assert.equal(seen[0].tools.includes('attach_file'), false);
  assert.match(seen[0].stable[0], /Files stay in HQ chat/);
});

test('chat files: uploads never sent are removed after a day', { skip }, async () => {
  const up = await upload(alex, 'old.txt', Buffer.from('old'));
  const key = (await db.query(`SELECT storage_key FROM hq_chat_files WHERE id=$1`, [up.body.file.id])).rows[0].storage_key;
  assert.equal(await cleanPending(db, cfg()), 0);
  await db.query(`UPDATE hq_chat_files SET created_at = now() - interval '25 hours'`);
  assert.equal(await cleanPending(db, cfg()), 1);
  assert.equal(fs.existsSync(path.join(filesDir, key)), false);
});
