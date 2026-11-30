// In-memory Airtable for the inbox-engine tests (2026-11-28): the tables as plain objects, a small formula matcher for
// the formulas these modules send ({Field}='v', {Field}&''='v', {Field}=n, {Field}!='', RECORD_ID()='rec…'; the same
// field more than once = OR, different fields = AND; anything else matches), and an HTTP face for stages that build
// their own client from the config. Fake data only.
import http from 'node:http';

export type Tables = Record<string, Record<string, Record<string, unknown>>>;
/** Formula field name → the field ID a row may be keyed by (rows keyed by name work too). */
const IDS: Record<string, string[]> = {
  'Workspace ID (Bison)': ['fldCjo0mB0snziNZQ'], lead_id: ['fldv66oGZQQ9Qscmb'], 'Workspace Record ID': ['fldBh0ugOqXpBy1I1'],
  Status: ['fldtrMYNj5kHZgtf2'], 'Emails Record': ['fldfFXcrX5ZoGbVkp'], Name: ['fld48x6Yg3v6RP30W'],
  ID: ['fldxSETE3D66RyWRH'], 'EmailBison Direct Campaign ID': ['fldpwHUDMMDeXORek'], 'EmailBison Generic Campaign ID': ['fld6h6ZPDeu2cgdTe'],
  reply_message_id: ['fldvARFWnr4H2wC8V'], 'Leads Email': ['fldVkWkLFCGP9O1Aw'], 'Campaign Name': ['fldEv7oM5BJPKJpiR'],
  'Workflow Stage': ['fldOVJmlGWxW1dveo'], 'Campaign Approval Source': ['fldgHA5CcgM885Itp'], 'Action Input': ['fldoFEqnb3EOLrCr6'],
};
const plain = (v: unknown): string => (Array.isArray(v) ? plain(v[0]) : v && typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : v === undefined || v === null ? '' : String(v));

export function matches(id: string, row: Record<string, unknown>, formula: string): boolean {
  const conds = new Map<string, { op: string; v: string }[]>();
  for (const m of formula.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)) conds.set('__id', [...(conds.get('__id') ?? []), { op: '=', v: m[1] }]);
  for (const m of formula.matchAll(/\{([^}]+)\}(?:&'')?\s*(!=|=)\s*(?:'([^']*)'|(\d+))/g)) {
    const [, f, op, s, n] = m;
    conds.set(f, [...(conds.get(f) ?? []), { op, v: s ?? n }]);
  }
  const fieldOk = (f: string, cs: { op: string; v: string }[]) => {
    const value = f === '__id' ? id : plain(row[f] ?? (IDS[f] ?? []).map((k) => row[k]).find((x) => x !== undefined));
    return cs.some((c) => (c.op === '=' ? value === c.v : value !== c.v));
  };
  const all = [...conds];
  if (!all.length) return true;
  // A formula that is one OR(...) matches when any condition does; otherwise every field must match.
  return /^OR\(/.test(formula.trim()) ? all.some(([f, cs]) => fieldOk(f, cs)) : all.every(([f, cs]) => fieldOk(f, cs));
}

export function memAirtable(tables: Tables) {
  const calls: string[] = [];
  let n = 0;
  const api = {
    calls, tables,
    async list(table: string, formula: string) {
      calls.push(`list ${table}`);
      return Object.entries(tables[table] ?? {}).filter(([id, f]) => matches(id, f, formula)).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: '2026-11-28T00:00:00.000Z' }));
    },
    async get(table: string, id: string) { calls.push(`get ${table}`); const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
    async create(table: string, fields: Record<string, unknown>) {
      calls.push(`create ${table}`);
      const id = `recMem${String(++n).padStart(11, '0')}`;
      (tables[table] ??= {})[id] = { ...fields };
      return id;
    },
    async update(table: string, id: string, fields: Record<string, unknown>) { calls.push(`update ${table} ${id}`); Object.assign((tables[table] ??= {})[id] ??= {}, fields); },
  };
  return api;
}
export type MemAirtable = ReturnType<typeof memAirtable>;

/** The same store over HTTP (the real Airtable client's paths: GET list, POST create, PATCH update). */
export async function serveAirtable(mem: MemAirtable): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const table = u.pathname.split('/')[3];
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      void mem.list(table, u.searchParams.get('filterByFormula') ?? '').then((records) => res.end(JSON.stringify({ records })));
      return;
    }
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const b = JSON.parse(body || '{}');
      const out = [];
      for (const r of b.records ?? []) {
        if (req.method === 'PATCH') { await mem.update(table, r.id, r.fields); out.push(r); } else out.push({ id: await mem.create(table, r.fields), fields: r.fields });
      }
      res.end(JSON.stringify({ records: out }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}
