// Fake Google token + Sheets endpoints. Checks the signed service-account login for real.
import http from 'node:http';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface FakeGoogle {
  url: string;
  keyFile: string;
  tabs: Record<string, string[][]>;
  tokenCalls: number;
  lastSub?: string;
  lastScope?: string;
  /** Scope of the separate Drive (sharing) sign-in. */
  lastDriveScope?: string;
  /** Written by the engine: sheet ID → tab → rows (row index 0 = sheet row 1). */
  written: Record<string, Record<string, string[][]>>;
  writes: number;
  maxWriteBytes: number;
  /** Grid size per sheet+tab, like real Google (new tabs: 1,000 rows x 26 columns). */
  grid: Record<string, { rows: number; cols: number }>;
  creates: number;
  /** Drive shares made: file ID + permission body. Set refuseShare to answer 403. */
  shares: Array<{ id: string; body: any }>;
  refuseShare?: boolean;
  /** Google Docs made by a multipart upload (the raw body). */
  docs: string[];
  close(): void;
}

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function startFakeGoogle(): Promise<FakeGoogle> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state: FakeGoogle = { url: '', keyFile: '', tabs: {}, tokenCalls: 0, written: {}, writes: 0, maxWriteBytes: 0, grid: {}, creates: 0, shares: [], docs: [], close: () => undefined };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    if (u.pathname === '/token') {
      state.tokenCalls++;
      const assertion = new URLSearchParams(body).get('assertion') ?? '';
      const [h, c, sig] = assertion.split('.');
      const ok = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig ?? '', 'base64url'));
      if (!ok) { res.writeHead(400); return res.end('{"error":"invalid_grant"}'); }
      const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
      state.lastSub = claims.sub;
      if (/\/auth\/drive$/.test(claims.scope)) state.lastDriveScope = claims.scope; else state.lastScope = claims.scope;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    }
    if (req.headers.authorization !== 'Bearer tok') { res.writeHead(401); return res.end('{}'); }
    const tabRange = (r: string) => { const m = r.match(/^'(.+)'!(.+)$/); return m ? { tab: m[1].replace(/''/g, "'"), range: m[2] } : null; };
    const json = (code: number, b: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const perm = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/permissions$/);
    if (perm && req.method === 'POST') {
      if (state.refuseShare) return json(403, { error: { code: 403, message: 'Sharing outside the domain is not allowed' } });
      state.shares.push({ id: decodeURIComponent(perm[1]), body: JSON.parse(body) });
      return json(200, { id: 'anyoneWithLink', type: 'anyone', role: 'commenter' });
    }
    if (u.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      state.docs.push(body);
      return json(200, { id: `doc-${state.docs.length}` });
    }
    if (u.pathname === '/v4/spreadsheets' && req.method === 'POST') {
      const b = JSON.parse(body); state.creates++;
      const id = `sheet-${state.creates}`;
      state.written[id] = Object.fromEntries(b.sheets.map((x: any) => [x.properties.title, []]));
      return json(200, { spreadsheetId: id });
    }
    const gridOf = (id: string, tab: string) => (state.grid[`${id}|${tab}`] ??= { rows: 1000, cols: 26 });
    const titleId = (title: string) => [...title].reduce((a, ch) => a + ch.charCodeAt(0), 0);
    const meta = u.pathname.match(/^\/v4\/spreadsheets\/([^/:]+)$/);
    if (meta && req.method === 'GET') {
      const id = decodeURIComponent(meta[1]);
      const titles = [...new Set([...Object.keys(state.written[id] ?? {}), ...Object.keys(state.tabs)])];
      return json(200, { sheets: titles.map((title) => ({ properties: { title, sheetId: titleId(title), gridProperties: { rowCount: gridOf(id, title).rows, columnCount: gridOf(id, title).cols } } })) });
    }
    const upd = u.pathname.match(/^\/v4\/spreadsheets\/([^/]+):batchUpdate$/);
    if (upd && req.method === 'POST') {
      const id = decodeURIComponent(upd[1]);
      for (const r of JSON.parse(body).requests) {
        if (r.addSheet) (state.written[id] ??= {})[r.addSheet.properties.title] = [];
        if (r.appendDimension) {
          const title = Object.keys(state.written[id] ?? {}).find((t) => titleId(t) === r.appendDimension.sheetId)!;
          const g = gridOf(id, title);
          if (r.appendDimension.dimension === 'ROWS') g.rows += r.appendDimension.length; else g.cols += r.appendDimension.length;
        }
      }
      return json(200, {});
    }
    const clr = decodeURIComponent(u.pathname).match(/^\/v4\/spreadsheets\/([^/]+)\/values\/'(.+)'!A:ZZ:clear$/);
    if (clr && req.method === 'POST') { ((state.written[clr[1]] ??= {})[clr[2].replace(/''/g, "'")] = []); return json(200, {}); }
    const put = decodeURIComponent(u.pathname).match(/^\/v4\/spreadsheets\/([^/]+)\/values\/'(.+)'!A(\d+)$/);
    if (put && req.method === 'PUT') {
      const vals = JSON.parse(body).values as unknown[][];
      const g = gridOf(put[1], put[2].replace(/''/g, "'"));
      if (Number(put[3]) - 1 + vals.length > g.rows) return json(400, { error: { code: 400, message: `Range exceeds grid limits. Max rows: ${g.rows}`, status: 'INVALID_ARGUMENT' } });
      state.writes++; state.maxWriteBytes = Math.max(state.maxWriteBytes, body.length);
      const tabRows = ((state.written[put[1]] ??= {})[put[2].replace(/''/g, "'")] ??= []);
      JSON.parse(body).values.forEach((row: any[], i: number) => { tabRows[Number(put[3]) - 1 + i] = row.map(String); });
      return json(200, {});
    }
    const bu = u.pathname.match(/^\/v4\/spreadsheets\/([^/]+)\/values:batchUpdate$/);
    if (bu && req.method === 'POST') {
      state.writes++;
      for (const d of JSON.parse(body).data ?? []) {
        ((state as any).rangeWrites ??= []).push(d);
        // Applied to a tab the engine wrote or a test seeded in `written` (tabs in `tabs` stay as seeded).
        const t = tabRange(String(d.range)), at = t?.range.match(/^([A-Z]+)(\d+)/);
        const rows = t && at ? state.written[bu[1]]?.[t.tab] : undefined;
        if (rows && at) (d.values as unknown[][]).forEach((vals, i) => vals.forEach((v, j) => { const r = (rows[Number(at[2]) - 1 + i] ??= []); r[colIndex(at[1]) + j] = String(v ?? ''); }));
      }
      return json(200, {});
    }
    const values = decodeURIComponent(u.pathname).match(/\/values\/(.+)$/);
    if (values) {
      const t = tabRange(values[1]);
      const sid = decodeURIComponent(u.pathname).match(/^\/v4\/spreadsheets\/([^/]+)\//)?.[1] ?? '';
      const data = t ? (state.tabs[t.tab] ?? state.written[sid]?.[t.tab]) : undefined;
      if (!t || !data) { res.writeHead(400); return res.end('{"error":"Unable to parse range"}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ values: t.range === 'A:ZZ' ? data : [data[0]] }));
    }
    if (u.pathname.endsWith('/values:batchGet')) {
      const out = u.searchParams.getAll('ranges').map((r) => {
        const t = tabRange(r)!;
        const i = colIndex(t.range.split(':')[0]);
        return { values: [state.tabs[t.tab].map((row) => row[i] ?? '')] };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ valueRanges: out }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  state.url = `http://localhost:${(server.address() as { port: number }).port}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'gsa-'));
  state.keyFile = path.join(dir, 'google-sa.json');
  writeFileSync(state.keyFile, JSON.stringify({
    client_email: 'engine@test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: `${state.url}/token`,
  }));
  state.close = () => server.close();
  return state;
}
