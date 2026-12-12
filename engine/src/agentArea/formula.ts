// Airtable formulas on the agent-area tables, read from Postgres (step 2, Alex 2026-12-11). Every caller filters with
// an Airtable formula ({Status}='New', IS_AFTER({When},DATEADD(NOW(),-1,'days')), …); this reads that formula and:
//   • evaluate(): answers it for one row, as Airtable would (the reference: every row returned passes it);
//   • pushdown(): turns the simple parts (a field equal to a text, a date after a fixed time, RECORD_ID()) into SQL,
//     so Postgres only sends back rows that can match. A part it cannot turn into SQL is checked by evaluate() only.
// A function Airtable has that is not here is refused with a clear error (never a silent wrong answer).
import { PermanentError } from '../errors.js';
import { areaField, type AreaField, type AreaTable } from './spec.js';

export type Node =
  | { k: 'str'; v: string } | { k: 'num'; v: number } | { k: 'field'; name: string }
  | { k: 'call'; fn: string; args: Node[] } | { k: 'bin'; op: string; a: Node; b: Node } | { k: 'neg'; a: Node };

const bad = (why: string) => new PermanentError(`Database: formula not understood (${why})`);

type Tok = { t: 'str' | 'num' | 'field' | 'id' | 'op' | '(' | ')' | ','; v: string };
function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let s = ''; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\' && i + 1 < src.length) { const n = src[i + 1]; s += n === 'n' ? '\n' : n === 't' ? '\t' : n; i += 2; continue; }
        s += src[i++];
      }
      if (i >= src.length) throw bad('a text is not closed');
      i++; out.push({ t: 'str', v: s }); continue;
    }
    if (c === '{') {
      const j = src.indexOf('}', i);
      if (j < 0) throw bad('a field name is not closed');
      out.push({ t: 'field', v: src.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (/[0-9.]/.test(c)) { const m = /^[0-9]*\.?[0-9]+(e[+-]?\d+)?/i.exec(src.slice(i)); if (!m) throw bad(`unexpected "${c}"`); out.push({ t: 'num', v: m[0] }); i += m[0].length; continue; }
    if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!; out.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
    const two = src.slice(i, i + 2);
    if (two === '!=' || two === '<=' || two === '>=' || two === '<>') { out.push({ t: 'op', v: two === '<>' ? '!=' : two }); i += 2; continue; }
    if ('&+-*/=<>'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    if (c === '(' || c === ')' || c === ',') { out.push({ t: c, v: c }); i++; continue; }
    throw bad(`unexpected "${c}"`);
  }
  return out;
}

/** The formula as a tree. Precedence, loosest first: comparisons, &, + -, * /, unary minus. */
export function parse(src: string): Node {
  const ts = tokens(String(src ?? ''));
  if (!ts.length) return { k: 'call', fn: 'TRUE', args: [] };
  let p = 0;
  const peek = () => ts[p];
  const take = (t?: Tok['t'], v?: string): Tok => {
    const x = ts[p];
    if (!x || (t && x.t !== t) || (v !== undefined && x.v !== v)) throw bad(`expected ${v ?? t ?? 'more'} at token ${p + 1}`);
    p++; return x;
  };
  const level = (ops: string[], next: () => Node) => (): Node => {
    let a = next();
    while (peek()?.t === 'op' && ops.includes(peek().v)) { const op = take().v; a = { k: 'bin', op, a, b: next() }; }
    return a;
  };
  const unary = (): Node => (peek()?.t === 'op' && peek().v === '-' ? (take(), { k: 'neg', a: unary() }) : peek()?.t === 'op' && peek().v === '+' ? (take(), unary()) : atom());
  const mul = level(['*', '/'], unary);
  const add = level(['+', '-'], mul);
  const cat = level(['&'], add);
  const cmp = level(['=', '!=', '<', '>', '<=', '>='], cat);
  function atom(): Node {
    const x = peek();
    if (!x) throw bad('it ends too early');
    if (x.t === 'str') { p++; return { k: 'str', v: x.v }; }
    if (x.t === 'num') { p++; return { k: 'num', v: Number(x.v) }; }
    if (x.t === 'field') { p++; return { k: 'field', name: x.v }; }
    if (x.t === '(') { p++; const e = cmp(); take(')'); return e; }
    if (x.t === 'id') {
      p++;
      const fn = x.v.toUpperCase();
      if (peek()?.t !== '(') {
        if (fn === 'TRUE' || fn === 'FALSE' || fn === 'BLANK') return { k: 'call', fn, args: [] };
        throw bad(`"${x.v}" is not a function call`);
      }
      take('(');
      const args: Node[] = [];
      if (peek()?.t !== ')') { args.push(cmp()); while (peek()?.t === ',') { p++; args.push(cmp()); } }
      take(')');
      return { k: 'call', fn, args };
    }
    throw bad(`unexpected "${x.v}"`);
  }
  const e = cmp();
  if (p < ts.length) throw bad(`unexpected "${ts[p].v}"`);
  return e;
}

// ---------- evaluate one row ----------

export type Val = string | number | boolean | null | Date | Val[];
export interface Row { id: string; createdTime: Date; modifiedAt: Date; fields: Record<string, unknown> }
export interface EvalCtx { table: AreaTable; now: Date; linkName?: (recId: string) => string | undefined }

const DAY = 86_400_000;
const UNITS: Record<string, number> = {
  ms: 1, millisecond: 1, milliseconds: 1, s: 1000, second: 1000, seconds: 1000, m: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: DAY, day: DAY, days: DAY, w: 7 * DAY, week: 7 * DAY, weeks: 7 * DAY,
};
const MONTHS: Record<string, number> = { M: 1, month: 1, months: 1, Q: 3, quarter: 3, quarters: 3, y: 12, year: 12, years: 12 };

const isDate = (v: unknown): v is Date => v instanceof Date;
export function toStr(v: Val): string {
  if (v === null || v === undefined) return '';
  if (isDate(v)) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (Array.isArray(v)) return v.map(toStr).join(', ');
  if (typeof v === 'boolean') return v ? '1' : '0';
  return String(v);
}
function toNum(v: Val): number {
  if (v === null || v === '' || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isDate(v)) return v.getTime();
  if (Array.isArray(v)) return v.length === 1 ? toNum(v[0]) : NaN;
  return Number(String(v).trim());
}
function toDate(v: Val): Date | null {
  if (v === null || v === '' || v === undefined) return null;
  if (isDate(v)) return Number.isNaN(v.getTime()) ? null : v;
  if (Array.isArray(v)) return v.length ? toDate(v[0]) : null;
  if (typeof v === 'number') return new Date(v);
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? null : new Date(ms);
}
export function truthy(v: Val): boolean {
  if (v === null || v === undefined || v === '' || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (Array.isArray(v)) return v.length > 0;
  if (isDate(v)) return !Number.isNaN(v.getTime());
  return true;
}
const blank = (v: Val) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const numeric = (v: Val) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)));

function compare(op: string, a: Val, b: Val): boolean {
  if (op === '=' || op === '!=') {
    let eq: boolean;
    if (blank(a) || blank(b)) eq = blank(a) && blank(b) || (blank(a) ? b === 0 || b === false : a === 0 || a === false);
    else if (isDate(a) || isDate(b)) { const x = toDate(a), y = toDate(b); eq = !!x && !!y && x.getTime() === y.getTime(); }
    else if ((typeof a === 'number' || typeof b === 'number') && numeric(a) && numeric(b)) eq = toNum(a) === toNum(b);
    else eq = toStr(a) === toStr(b);
    return op === '=' ? eq : !eq;
  }
  let x: number, y: number;
  if (isDate(a) || isDate(b)) { const da = toDate(a), db = toDate(b); if (!da || !db) return false; x = da.getTime(); y = db.getTime(); }
  else if (numeric(a) && numeric(b) || typeof a === 'number' || typeof b === 'number') { x = toNum(a); y = toNum(b); }
  else { const s = toStr(a), t = toStr(b); return op === '<' ? s < t : op === '>' ? s > t : op === '<=' ? s <= t : s >= t; }
  return op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y;
}

function addTo(d: Date, n: number, unitRaw: string): Date {
  const unit = String(unitRaw ?? 'days').trim();
  const mul = UNITS[unit] ?? UNITS[unit.toLowerCase()];
  if (mul) return new Date(d.getTime() + n * mul);
  const months = MONTHS[unit] ?? MONTHS[unit.toLowerCase()];
  if (months) { const x = new Date(d.getTime()); x.setUTCMonth(x.getUTCMonth() + Math.trunc(n * months)); return x; }
  throw bad(`unknown date unit "${unit}"`);
}

/** A field's value for a formula, as Airtable shows it: dates as dates, links as the linked records' names. */
function fieldVal(f: AreaField, row: Row, ctx: EvalCtx): Val {
  // A formula that uses NOW()/TODAY() is worked out now, not read from the last time Airtable stored it.
  if (f.type === 'formula' && f.volatile && f.formula) return evaluate(parsedFormula(f.formula), row, ctx);
  const raw = row.fields[f.id];
  if (raw === undefined || raw === null || raw === '') return null;
  // A rich-text cell someone cleared keeps a lone line break ("\n"); Airtable's formulas count it as empty (seen 2026-12-11).
  if (f.type === 'richText' && typeof raw === 'string' && /^\n*$/.test(raw)) return null;
  switch (f.type) {
    case 'number': case 'percent': case 'currency': return typeof raw === 'number' ? raw : Number(raw);
    case 'dateTime': case 'date': case 'lastModifiedTime': case 'createdTime': return toDate(String(raw));
    case 'checkbox': return raw === true || raw === 1 || raw === 'true' ? 1 : null;
    case 'multipleRecordLinks': return (Array.isArray(raw) ? raw : [raw]).map((id) => ctx.linkName?.(String(id)) ?? String(id));
    case 'multipleLookupValues': return (Array.isArray(raw) ? raw : [raw]).map((x) => (x && typeof x === 'object' ? String((x as { name?: unknown }).name ?? '') : (x as Val)));
    case 'aiText': return raw && typeof raw === 'object' ? ((raw as { value?: unknown }).value as Val) ?? null : String(raw);
    case 'button': return raw && typeof raw === 'object' ? String((raw as { label?: unknown }).label ?? '') : String(raw);
    case 'formula':
      if (f.result === 'number') return typeof raw === 'number' ? raw : Number(raw);
      if (f.result === 'date') return toDate(String(raw));
      break;
  }
  if (typeof raw === 'object') return String((raw as { name?: unknown }).name ?? '');
  return String(raw);
}

/** The table's "last modified" field that watches exactly this one field, if there is one. */
function watchField(table: AreaTable, name: string): AreaField | undefined {
  const target = areaField(table, name);
  return target ? table.fields.find((x) => x.type === 'lastModifiedTime' && x.refs?.length === 1 && x.refs[0] === target.id) : undefined;
}

const FORMULAS = new Map<string, Node>();
/** A field's own formula, parsed once. */
function parsedFormula(src: string): Node {
  let n = FORMULAS.get(src);
  if (!n) { n = parse(src); FORMULAS.set(src, n); }
  return n;
}

/** A volatile formula field's value as Airtable would return it (dates as ISO text). */
export function volatileValue(f: AreaField, row: Row, ctx: EvalCtx): unknown {
  const v = fieldVal(f, row, ctx);
  if (v === null || v === undefined) return undefined;
  if (isDate(v)) return Number.isNaN(v.getTime()) ? undefined : v.toISOString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) return v;
  const str = toStr(v);
  return str === '' ? undefined : str;
}

export function evaluate(n: Node, row: Row, ctx: EvalCtx): Val {
  const ev = (x: Node) => evaluate(x, row, ctx);
  switch (n.k) {
    case 'str': return n.v;
    case 'num': return n.v;
    case 'neg': return -toNum(ev(n.a));
    case 'field': {
      const f = areaField(ctx.table, n.name);
      if (!f) throw bad(`unknown field {${n.name}} in ${ctx.table.name}`);
      return fieldVal(f, row, ctx);
    }
    case 'bin': {
      const a = ev(n.a), b = ev(n.b);
      if (n.op === '&') return toStr(a) + toStr(b);
      if (n.op === '+') { if (isDate(a) || isDate(b)) return toStr(a) + toStr(b); return toNum(a) + toNum(b); }
      if (n.op === '-') return toNum(a) - toNum(b);
      if (n.op === '*') return toNum(a) * toNum(b);
      if (n.op === '/') { const d = toNum(b); return d === 0 ? NaN : toNum(a) / d; }
      return compare(n.op, a, b);
    }
    case 'call': return call(n.fn, n.args, row, ctx);
  }
}

function call(fn: string, args: Node[], row: Row, ctx: EvalCtx): Val {
  const ev = (i: number): Val => (i < args.length ? evaluate(args[i], row, ctx) : null);
  const s = (i: number) => toStr(ev(i));
  switch (fn) {
    case 'TRUE': return true;
    case 'FALSE': return false;
    case 'BLANK': return null;
    case 'AND': return args.every((_, i) => truthy(ev(i)));
    case 'OR': return args.some((_, i) => truthy(ev(i)));
    case 'NOT': return !truthy(ev(0));
    case 'XOR': return args.filter((_, i) => truthy(ev(i))).length % 2 === 1;
    case 'IF': return truthy(ev(0)) ? ev(1) : ev(2);
    case 'SWITCH': {
      const v = ev(0);
      for (let i = 1; i + 1 < args.length; i += 2) if (compare('=', v, ev(i))) return ev(i + 1);
      return args.length % 2 === 0 ? ev(args.length - 1) : null;
    }
    case 'RECORD_ID': return row.id;
    case 'CREATED_TIME': return row.createdTime;
    case 'LAST_MODIFIED_TIME': {
      // LAST_MODIFIED_TIME({field}): the table's own "last modified" field that watches exactly that field, when there is one.
      if (args[0]?.k === 'field') {
        const watch = watchField(ctx.table, args[0].name);
        if (watch) return toDate(String(row.fields[watch.id] ?? '')) ?? null;
      }
      return row.modifiedAt;
    }
    case 'NOW': return ctx.now;
    case 'TODAY': return new Date(Math.floor(ctx.now.getTime() / DAY) * DAY);
    case 'DATEADD': { const d = toDate(ev(0)); return d ? addTo(d, toNum(ev(1)), s(2) || 'days') : null; }
    case 'DATETIME_PARSE': return toDate(s(0));
    case 'DATETIME_DIFF': {
      const a = toDate(ev(0)), b = toDate(ev(1));
      if (!a || !b) return null;
      const unit = s(2) || 'seconds';
      const mul = UNITS[unit] ?? UNITS[unit.toLowerCase()];
      if (mul) return Math.trunc((a.getTime() - b.getTime()) / mul);
      const months = MONTHS[unit] ?? MONTHS[unit.toLowerCase()];
      if (months) return Math.trunc(((a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth()) / months);
      throw bad(`unknown date unit "${unit}"`);
    }
    case 'IS_AFTER': case 'IS_BEFORE': {
      const a = toDate(ev(0)), b = toDate(ev(1));
      if (!a || !b) return false;
      return fn === 'IS_AFTER' ? a.getTime() > b.getTime() : a.getTime() < b.getTime();
    }
    case 'IS_SAME': {
      const a = toDate(ev(0)), b = toDate(ev(1));
      if (!a || !b) return false;
      const unit = s(2).toLowerCase();
      if (!unit || unit === 'milliseconds' || unit === 'ms') return a.getTime() === b.getTime();
      if (unit.startsWith('day')) return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
      if (unit.startsWith('month')) return a.toISOString().slice(0, 7) === b.toISOString().slice(0, 7);
      if (unit.startsWith('year')) return a.getUTCFullYear() === b.getUTCFullYear();
      const mul = UNITS[unit]; if (mul) return Math.floor(a.getTime() / mul) === Math.floor(b.getTime() / mul);
      throw bad(`unknown date unit "${unit}"`);
    }
    case 'FIND': { const i = s(1).indexOf(s(0), Math.max(0, toNum(ev(2)) - 1)); return s(0) === '' ? 0 : i + 1; }
    case 'SEARCH': { const i = s(1).toLowerCase().indexOf(s(0).toLowerCase(), Math.max(0, toNum(ev(2)) - 1)); return i < 0 ? null : i + 1; }
    case 'LEFT': return s(0).slice(0, Math.max(0, toNum(ev(1))));
    case 'RIGHT': { const n = Math.max(0, toNum(ev(1))); return n ? s(0).slice(-n) : ''; }
    case 'MID': return s(0).substr(Math.max(0, toNum(ev(1)) - 1), Math.max(0, toNum(ev(2))));
    case 'LEN': return s(0).length;
    case 'LOWER': return s(0).toLowerCase();
    case 'UPPER': return s(0).toUpperCase();
    case 'TRIM': return s(0).trim();
    case 'T': { const v = ev(0); return typeof v === 'string' ? v : ''; }
    case 'SUBSTITUTE': return s(0).split(s(1)).join(s(2));
    case 'CONCATENATE': return args.map((_, i) => s(i)).join('');
    case 'REPT': return s(0).repeat(Math.max(0, Math.min(1000, toNum(ev(1)))));
    case 'ARRAYJOIN': { const v = ev(0); const sep = args.length > 1 ? s(1) : ', '; return Array.isArray(v) ? v.map(toStr).join(sep) : toStr(v); }
    case 'ARRAYCOMPACT': { const v = ev(0); return Array.isArray(v) ? v.filter((x) => !blank(x)) : v; }
    case 'ARRAYUNIQUE': { const v = ev(0); return Array.isArray(v) ? [...new Set(v.map(toStr))] : v; }
    case 'REGEX_MATCH': { try { return new RegExp(s(1)).test(s(0)); } catch { throw bad('a REGEX_MATCH pattern is not valid'); } }
    case 'VALUE': return toNum(s(0).replace(/[^0-9.+-eE]/g, '')) || 0;
    case 'INT': return Math.floor(toNum(ev(0)));
    case 'ROUND': { const p = 10 ** toNum(ev(1)); return Math.round(toNum(ev(0)) * p) / p; }
    case 'ABS': return Math.abs(toNum(ev(0)));
    case 'MAX': return Math.max(...args.map((_, i) => toNum(ev(i))));
    case 'MIN': return Math.min(...args.map((_, i) => toNum(ev(i))));
    case 'COUNTALL': { const v = ev(0); return Array.isArray(v) ? v.length : blank(v) ? 0 : 1; }
    default: throw bad(`${fn}() is not supported on the Postgres copy`);
  }
}

/** Does this row match the formula (Airtable's filterByFormula)? */
export const matches = (n: Node, row: Row, ctx: EvalCtx) => truthy(evaluate(n, row, ctx));

/** Field names a formula uses (to know which fields to read and whether linked names are needed). */
export function fieldsUsed(n: Node, out = new Set<string>()): Set<string> {
  if (n.k === 'field') out.add(n.name);
  else if (n.k === 'bin') { fieldsUsed(n.a, out); fieldsUsed(n.b, out); }
  else if (n.k === 'neg') fieldsUsed(n.a, out);
  else if (n.k === 'call') for (const a of n.args) fieldsUsed(a, out);
  return out;
}

// ---------- SQL for the simple parts ----------

const ROW_DEPENDENT = new Set(['RECORD_ID', 'CREATED_TIME', 'LAST_MODIFIED_TIME']);
function constant(n: Node): boolean {
  if (n.k === 'field') return false;
  if (n.k === 'call') return !ROW_DEPENDENT.has(n.fn) && n.args.every(constant);
  if (n.k === 'bin') return constant(n.a) && constant(n.b);
  if (n.k === 'neg') return constant(n.a);
  return true;
}
/** A field ID safe to write into SQL: exactly fld + 14 letters or digits. */
export function safeId(id: string): string {
  if (!/^fld[A-Za-z0-9]{14}$/.test(id)) throw bad(`bad field id ${id}`);
  return id;
}
const TEXTY = new Set(['singleLineText', 'multilineText', 'url', 'singleSelect', 'email', 'phoneNumber', 'richText']);
/** Stored as text in Postgres, so SQL can compare it (a NOW()/TODAY() formula is not stored: it is worked out at read). */
const texty = (f: AreaField) => TEXTY.has(f.type) || (f.type === 'formula' && !f.volatile && f.result === 'text');
const datey = (f: AreaField) => ['dateTime', 'lastModifiedTime', 'createdTime'].includes(f.type) || (f.type === 'formula' && !f.volatile && f.result === 'date');

/**
 * SQL (on table agent_area: rec_id, created_time, modified_at, fields) for the parts of the formula Postgres can check.
 * Returns conditions that every matching row meets (a row that meets them may still fail the whole formula: evaluate()
 * has the last word) and whether the SQL is the whole formula (then sorting and the row limit can be done in SQL too).
 */
export function pushdown(n: Node, table: AreaTable, now: Date, params: unknown[]): { where: string[]; complete: boolean } {
  const conj = (x: Node): Node[] => (x.k === 'call' && x.fn === 'AND' ? x.args.flatMap(conj) : [x]);
  const where: string[] = [];
  let complete = true;
  const st = { exact: true };
  for (const c of conj(n)) {
    const sql = one(c, table, now, params, st);
    if (sql === null) complete = false; else if (sql !== 'TRUE') where.push(sql);
  }
  return { where, complete: complete && st.exact };
}

function one(n: Node, table: AreaTable, now: Date, params: unknown[], st: { exact: boolean } = { exact: true }): string | null {
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  if (n.k === 'call' && n.fn === 'TRUE' && !n.args.length) return 'TRUE';
  if (n.k === 'call' && (n.fn === 'AND' || n.fn === 'OR') && n.args.length) {
    const save = params.length;
    const parts = n.args.map((a) => one(a, table, now, params, st));
    if (parts.some((x) => x === null)) { params.length = save; return null; }
    return `(${parts.join(n.fn === 'AND' ? ' AND ' : ' OR ')})`;
  }
  // The history writer's anchor read (n8n DulcyCanonicalHistoryAdmissionV2, 2026-12-12): LEFT({f},N)="text" and
  // FIND("text",{f}&"")>0 are checked in SQL, so 17k Reply Agent Events are not read into the engine for every send.
  const textOf = (x: Node): string | null => {
    const fx = x.k === 'field' ? x : x.k === 'bin' && x.op === '&' && x.a.k === 'field' && x.b.k === 'str' && x.b.v === '' ? x.a : null;
    const f = fx ? areaField(table, fx.name) : undefined;
    return f && texty(f) ? `coalesce((fields->>'${safeId(f.id)}'),'')` : null;
  };
  if (n.k === 'bin' && n.op === '=' && n.a.k === 'call' && n.a.fn === 'LEFT' && n.a.args.length === 2 && n.a.args[1].k === 'num' && n.b.k === 'str') {
    const col = textOf(n.a.args[0]);
    if (col && n.a.args[1].v >= 0) return `left(${col}, ${Math.floor(n.a.args[1].v)}) = ${p(n.b.v)}`;
    return null;
  }
  // Manual Emails Sent's contact search (2026-12-12): ({f}&'')='text' and LOWER(TRIM({f}))='text' in SQL too.
  if (n.k === 'bin' && n.op === '=' && n.a.k === 'bin' && n.a.op === '&' && n.a.a.k === 'field' && n.a.b.k === 'str' && n.a.b.v === '' && n.b.k === 'str') {
    const f = areaField(table, n.a.a.name);
    if (f && texty(f)) return `coalesce((fields->>'${safeId(f.id)}'),'') = ${p(n.b.v)}`;
    // A whole number reads the same as text in Postgres and in the formula (123 → "123").
    if (f && f.type === 'number' && /^-?[1-9]\d{0,14}$|^0$/.test(n.b.v)) return `(fields->>'${safeId(f.id)}') = ${p(n.b.v)}`;
    return null;
  }
  if (n.k === 'bin' && n.op === '=' && n.a.k === 'call' && n.a.fn === 'LOWER' && n.a.args.length === 1 && n.a.args[0].k === 'call' && n.a.args[0].fn === 'TRIM' && n.a.args[0].args.length === 1 && n.b.k === 'str' && /^[\x01-\x7f]+$/.test(n.b.v)) {
    const col = textOf(n.a.args[0].args[0]);
    // A wider net (contains, any non-ASCII value kept); evaluate() then checks each row exactly.
    if (col) { st.exact = false; return `(strpos(lower(${col}), ${p(n.b.v.toLowerCase())}) > 0 OR ${col} ~ '[^\\x01-\\x7f]')`; }
    return null;
  }
  if (n.k === 'bin' && n.op === '>' && n.a.k === 'call' && n.a.fn === 'FIND' && n.a.args.length === 2 && n.a.args[0].k === 'str' && n.b.k === 'num' && n.b.v === 0) {
    const col = textOf(n.a.args[1]);
    if (col) return n.a.args[0].v === '' ? 'FALSE' : `strpos(${col}, ${p(n.a.args[0].v)}) > 0`;
    return null;
  }
  if (n.k === 'bin' && (n.op === '=' || n.op === '!=')) {
    const [fNode, lit] = n.a.k === 'field' && n.b.k === 'str' ? [n.a, n.b] : n.b.k === 'field' && n.a.k === 'str' ? [n.b, n.a] : [null, null];
    if (fNode && lit) {
      const f = areaField(table, fNode.name);
      if (!f || !texty(f)) return null;
      // Field IDs come from the fixed spec (checked below), so they go in the SQL as written: the expression indexes apply.
      const col = `(fields->>'${safeId(f.id)}')`;
      const val = f.type === 'richText' ? `btrim(coalesce(${col},''), E'\\n')` : `coalesce(${col},'')`; // a cleared rich-text cell is "\n"
      if (lit.v === '') return n.op === '=' ? `${val} = ''` : `${val} <> ''`;
      return n.op === '=' ? `${col} = ${p(lit.v)}` : `coalesce(${col},'') <> ${p(lit.v)}`;
    }
    const isRid = (x: Node) => x.k === 'call' && x.fn === 'RECORD_ID';
    const ridLit = isRid(n.a) && n.b.k === 'str' ? n.b.v : isRid(n.b) && n.a.k === 'str' ? n.a.v : null;
    if (ridLit !== null) return `rec_id ${n.op === '=' ? '=' : '<>'} ${p(ridLit)}`;
    return null;
  }
  if (n.k === 'call' && (n.fn === 'IS_AFTER' || n.fn === 'IS_BEFORE') && n.args.length === 2 && constant(n.args[1])) {
    const x = n.args[0];
    const at = toDate(evaluate(n.args[1], { id: '', createdTime: now, modifiedAt: now, fields: {} }, { table, now }));
    if (!at) return 'FALSE';
    const cmp = n.fn === 'IS_AFTER' ? '>' : '<';
    if (x.k === 'call' && x.fn === 'LAST_MODIFIED_TIME') {
      // LAST_MODIFIED_TIME({field}) reads the field's own "last modified" field when the table has one, as evaluate() does.
      const w = x.args[0]?.k === 'field' ? watchField(table, x.args[0].name) : undefined;
      if (w) return `(fields->>'${safeId(w.id)}') ${cmp} ${p(at.toISOString())}`;
      return `modified_at ${cmp} ${p(at.toISOString())}::timestamptz`;
    }
    if (x.k === 'call' && x.fn === 'CREATED_TIME') return `created_time ${cmp} ${p(at.toISOString())}::timestamptz`;
    if (x.k === 'field') {
      const f = areaField(table, x.name);
      // Dates are stored as ISO text (always toISOString()), so text order is time order.
      if (f && datey(f)) return `(fields->>'${safeId(f.id)}') ${cmp} ${p(at.toISOString())}`;
      // Date-only fields (YYYY-MM-DD): a day-wide superset (the exact test runs on each row after).
      if (f && f.type === 'date') st.exact = false;
      if (f && f.type === 'date') return `(fields->>'${safeId(f.id)}') ${cmp}= ${p(at.toISOString().slice(0, 10))}`;
    }
    return null;
  }
  return null;
}
