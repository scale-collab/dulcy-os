// HQ chat: airtable_query, the analysis tool every agent has (Alex 2026-12-02: "it should be able to see any history
// ever"; "I've got 5+ years of data, what do I need to test?"). Where airtable_lookup returns up to 50 rows to read,
// airtable_query goes through EVERY matching row (all history, up to MAX_SCAN) and returns totals: a count, sums and
// averages of number fields, grouped by up to 2 fields, plus a few sample rows. Conditions cover any field: equals,
// contains, a regular expression (e.g. copy that uses an enrichment variable like {KEYWORD}), empty / not empty,
// greater / less than, and dates after / before a date or N days ago.
// Same hard rules as airtable_lookup (chatLookup.ts): read-only, secret fields never read, owner-only tables and money
// fields for the owner only, members never see the owner-only agents' rows.
import type { AirtableRecord } from '../providers/airtable.js';
import {
  type LookupAirtable, type LookupUser, type SchemaField, type SchemaTable,
  allowedField, equalsFormula, esc, fieldByName, findLookupTable, isNumeric, loadSchema, tablesFor,
} from './chatLookup.js';

/** Rows scanned at most per query (Airtable pages of 100). */
export const MAX_SCAN = 100_000;
const MAX_GROUPS = 200;
const MAX_WHERE = 10;

export type WhereOp = 'equals' | 'not_equals' | 'contains' | 'not_contains' | 'matches' | 'empty' | 'not_empty' | 'gt' | 'lt' | 'after' | 'before';
export interface Where { field: string; op: WhereOp; value?: string | number | boolean; days_ago?: number }
export interface QueryInput {
  table?: string; where?: Where[]; group_by?: string[]; sum?: string[]; avg?: string[]; sample?: number; sample_fields?: string[]; max_rows?: number;
}

const ref = (f: SchemaField) => `{${f.name}}`;
const txt = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? v.map(txt).filter(Boolean).join(', ') : typeof v === 'object' ? String((v as any).name ?? (v as any).filename ?? '') : String(v));
const isDate = (f: SchemaField) => ['date', 'dateTime', 'createdTime', 'lastModifiedTime'].includes(f.type) || (['formula', 'rollup'].includes(f.type) && /date/i.test(f.resultType ?? ''));

/** One condition as an Airtable formula. Throws a plain message the agent can act on. Pure. */
export function whereFormula(f: SchemaField, w: Where): string {
  const v = w.value === undefined || w.value === null ? '' : String(w.value);
  const asText = `LOWER(${ref(f)}&'')`;
  switch (w.op) {
    case 'equals': return equalsFormula(f, v);
    case 'not_equals': return `NOT(${equalsFormula(f, v)})`;
    case 'contains': return `FIND('${esc(v.toLowerCase())}',${asText})`;
    case 'not_contains': return `NOT(FIND('${esc(v.toLowerCase())}',${asText}))`;
    case 'matches': {
      if (!v) throw new Error(`matches needs a value (a regular expression) for ${f.name}`);
      try { new RegExp(v); } catch { throw new Error(`"${v}" is not a valid regular expression`); }
      return `REGEX_MATCH(${ref(f)}&'','${esc(v)}')`;
    }
    case 'empty': return `${ref(f)}&''=''`;
    case 'not_empty': return `${ref(f)}&''!=''`;
    case 'gt': case 'lt': {
      if (!Number.isFinite(Number(v))) throw new Error(`${w.op} needs a number for ${f.name}`);
      return `${ref(f)}${w.op === 'gt' ? '>' : '<'}${Number(v)}`;
    }
    case 'after': case 'before': {
      const when = w.days_ago !== undefined && Number.isFinite(Number(w.days_ago))
        ? `DATEADD(TODAY(),-${Math.max(0, Math.trunc(Number(w.days_ago)))},'days')`
        : /^\d{4}-\d{2}-\d{2}/.test(v) ? `DATETIME_PARSE('${esc(v.slice(0, 10))}','YYYY-MM-DD')` : null;
      if (!when) throw new Error(`${w.op} needs a date (YYYY-MM-DD) or days_ago for ${f.name}`);
      if (!isDate(f)) throw new Error(`${f.name} is not a date field (${f.type}): use equals / contains / gt / lt`);
      return `${w.op === 'after' ? 'IS_AFTER' : 'IS_BEFORE'}(${ref(f)},${when})`;
    }
    default: throw new Error(`unknown op "${String(w.op)}"`);
  }
}

interface Group { key: Record<string, string>; count: number; sums: Record<string, number>; avg_of: Record<string, { n: number; total: number }> }

/** The totals over the rows. Pure. */
export function aggregate(rows: AirtableRecord[], groupBy: SchemaField[], sums: SchemaField[], avgs: SchemaField[]) {
  const groups = new Map<string, Group>();
  const totals: Group = { key: {}, count: 0, sums: {}, avg_of: {} };
  const add = (g: Group, r: AirtableRecord) => {
    g.count++;
    for (const f of sums) { const n = Number(r.fields[f.id]); if (Number.isFinite(n)) g.sums[f.name] = (g.sums[f.name] ?? 0) + n; }
    for (const f of avgs) { const n = Number(r.fields[f.id]); if (Number.isFinite(n) && r.fields[f.id] !== null && r.fields[f.id] !== '') { const a = (g.avg_of[f.name] ??= { n: 0, total: 0 }); a.n++; a.total += n; } }
  };
  for (const r of rows) {
    add(totals, r);
    if (!groupBy.length) continue;
    const key: Record<string, string> = {};
    for (const f of groupBy) key[f.name] = txt(r.fields[f.id]).slice(0, 120) || '(empty)';
    const k = JSON.stringify(key);
    add(groups.get(k) ?? (groups.set(k, { key, count: 0, sums: {}, avg_of: {} }), groups.get(k)!), r);
  }
  const view = (g: Group) => ({
    ...(Object.keys(g.key).length ? { group: g.key } : {}), count: g.count,
    ...(Object.keys(g.sums).length ? { sum: Object.fromEntries(Object.entries(g.sums).map(([k, v]) => [k, Math.round(v * 100) / 100])) } : {}),
    ...(Object.keys(g.avg_of).length ? { avg: Object.fromEntries(Object.entries(g.avg_of).map(([k, a]) => [k, a.n ? Math.round((a.total / a.n) * 100) / 100 : null])) } : {}),
  });
  const list = [...groups.values()].sort((a, b) => b.count - a.count);
  return { total: view(totals), groups: list.slice(0, MAX_GROUPS).map(view), group_count: list.length };
}

/** airtable_query: totals over every matching row of one table. Throws a plain message the agent can act on. */
export async function airtableQuery(at: LookupAirtable, knowledgeDir: string, u: LookupUser, input: QueryInput): Promise<{ source: string; note: string; data: any }> {
  const reg = findLookupTable(String(input.table ?? ''));
  if (!reg || (reg.ownerOnly && !u.owner)) throw new Error(`${reg ? `${reg.key} is owner-only.` : `Unknown table "${String(input.table ?? '')}".`} Tables: ${tablesFor(u).join('; ')}`);
  const { tables } = await loadSchema(at, knowledgeDir);
  const t: SchemaTable | undefined = tables.find((x) => x.id === reg.id);
  if (!t) throw new Error(`the schema of ${reg.key} is not available right now`);
  const field = (name: string, why: string): SchemaField => {
    const f = fieldByName(t, String(name));
    if (!f) throw new Error(`No field named "${name}" in ${t.name} (${why}). Use airtable_lookup with list_fields: true to see the field names.`);
    const ok = allowedField(f, u);
    if (ok !== 'ok') throw new Error(`${f.name} cannot be used: ${ok === 'secret' ? 'it is a secret field' : 'it is owner-only'}`);
    return f;
  };
  const where = (input.where ?? []).slice(0, MAX_WHERE);
  const formula = where.map((w) => whereFormula(field(w.field, 'where'), w));
  const groupBy = (input.group_by ?? []).slice(0, 2).map((n) => field(n, 'group_by'));
  const num = (n: string, why: string) => { const f = field(n, why); if (!isNumeric(f)) throw new Error(`${f.name} is not a number field (${f.type}): it cannot be summed or averaged`); return f; };
  const sums = (input.sum ?? []).slice(0, 8).map((n) => num(n, 'sum'));
  const avgs = (input.avg ?? []).slice(0, 8).map((n) => num(n, 'avg'));
  const sampleN = Math.min(20, Math.max(0, Math.trunc(Number(input.sample) || 0)));
  const sampleFields = sampleN ? (input.sample_fields?.length ? input.sample_fields : [t.fields.find((f) => f.id === t.primaryFieldId)?.name ?? '']).filter(Boolean).slice(0, 12).map((n) => field(n, 'sample_fields')) : [];
  const max = Math.min(MAX_SCAN, Math.max(1, Math.trunc(Number(input.max_rows) || MAX_SCAN)));
  // Members: the fields the row rule needs (the owner-only agents' rows are dropped).
  const ruleIds = !u.owner && reg.memberRowHidden ? t.fields.filter((f) => /^(agent|action)$/i.test(f.name)).map((f) => f.id) : [];
  const ids = [...new Set([...groupBy, ...sums, ...avgs, ...sampleFields].map((f) => f.id).concat(ruleIds))];
  const f = formula.length > 1 ? `AND(${formula.join(',')})` : formula[0] ?? '';
  let rows = await at.list(t.id, f, ids.length ? ids : [t.primaryFieldId], max + 1);
  if (!u.owner && reg.memberRowHidden) rows = rows.filter((r) => !reg.memberRowHidden!(r.fields));
  const cut = rows.length > max;
  rows = rows.slice(0, max);
  const agg = aggregate(rows, groupBy, sums, avgs);
  const sample = rows.slice(0, sampleN).map((r) => ({ record_id: r.id, ...Object.fromEntries(sampleFields.map((sf) => [sf.name, txt(r.fields[sf.id]).slice(0, 300)])) }));
  return {
    source: t.name,
    note: `${agg.total.count.toLocaleString('en-US')} rows${cut ? ` (stopped at ${max.toLocaleString('en-US')})` : ''}${groupBy.length ? `, ${agg.group_count} groups` : ''}`,
    data: { table: reg.key, filter: f || 'all rows', ...agg, ...(sample.length ? { sample } : {}), ...(cut ? { cut: `Only the first ${max.toLocaleString('en-US')} matching rows were counted: narrow the where.` } : {}) },
  };
}

export const AIRTABLE_QUERY_TOOL = {
  name: 'airtable_query',
  description: "Analyse ANY table of Dulcy's Airtable over ALL its history (read-only): goes through every matching row (up to 100,000) and returns the count, sums and averages of number fields, grouped by up to 2 fields, plus optional sample rows. Use it for any 'how many / which works better / compare / over time' question instead of guessing or saying there is no data: e.g. replies by lead status for one client since a date; campaigns whose Email 1 copy matches an enrichment variable (where op matches, value \\{[A-Z_]+\\} excluding {FIRST_NAME}/{COMPANY}) vs not, summing sent / replies / interested; interested by industry. Get field names first with airtable_lookup list_fields: true.",
  input_schema: {
    type: 'object',
    properties: {
      table: { type: 'string', description: 'Table name, e.g. campaigns, emails, lead_lists, email_accounts, sales_data' },
      where: {
        type: 'array', description: 'All must hold (AND). Up to 10.',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string' },
            op: { type: 'string', enum: ['equals', 'not_equals', 'contains', 'not_contains', 'matches', 'empty', 'not_empty', 'gt', 'lt', 'after', 'before'] },
            value: { type: ['string', 'number', 'boolean'], description: 'matches = a regular expression; after/before = YYYY-MM-DD' },
            days_ago: { type: 'integer', minimum: 0, description: 'after/before: N days before today instead of a date' },
          },
          required: ['field', 'op'], additionalProperties: false,
        },
      },
      group_by: { type: 'array', items: { type: 'string' }, description: 'Up to 2 fields' },
      sum: { type: 'array', items: { type: 'string' }, description: 'Number fields to total' },
      avg: { type: 'array', items: { type: 'string' }, description: 'Number fields to average' },
      sample: { type: 'integer', minimum: 0, maximum: 20, description: 'Sample rows to include (default 0)' },
      sample_fields: { type: 'array', items: { type: 'string' } },
      max_rows: { type: 'integer', minimum: 1, maximum: 100000 },
    },
    required: ['table'], additionalProperties: false,
  },
} as const;
