// HQ chat: a general READ-ONLY Airtable lookup for every chat agent (Alex 2026-11-30: Riley could not answer
// "which campaign is 607?"; "it's supposed to be a smart system that has access to all the data it needs").
// airtable_lookup({table, search?, field_equals?, record_id?, fields?, sort_field?, sort_desc?, limit?, list_fields?})
// reads one of the main base's known tables by NAME: table and field names are turned into IDs from the base's
// schema (Airtable's schema read, cached; else the repo's snapshot airtable/schema/dulcy-base.schema.json; plus
// the engine's own field maps for the tables the snapshot does not have).
// Hard rules:
//  - read-only: only list() is called; nothing is written.
//  - secret fields are never read, returned, searched or matched (SECRET_FIELD, by field name): API keys,
//    passwords, tokens, webhook secrets, Logins, 2FA, Xero ids, ... Tables made of secrets are not offered at all.
//  - a member (not the owner) never sees owner-only tables (money, contracts, content, team), money fields
//    (MONEY_FIELD or a currency field) or rows of owner-only agents (Ledger, Sienna) in Decisions / Activity Log.
//  - at most 50 rows, values and the whole answer are cut to a size.
import fs from 'node:fs';
import path from 'node:path';
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { OWNER_ONLY } from './agents.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { ACTIVITY, AF } from '../activity.js';
import { ISSUES, IF } from '../agents/riley.js';

export interface SchemaField { id: string; name: string; type: string; linkedTableId?: string; resultType?: string }
export interface SchemaTable { id: string; name: string; primaryFieldId: string; fields: SchemaField[] }
/** The Airtable client as the lookup needs it: list, and the schema read when the real client is there. */
export type LookupAirtable = Pick<HqAirtable, 'list'> & { tables?: () => Promise<any[]> };

/** Field names never read or shown (secrets). Tested in hqChatLookup.test.ts. */
export const SECRET_FIELD = /\bapi\b|api[\s_-]?key|apikey|\bkeys?\b|secret|passw|\bpwd\b|token|webhook|\blogins?\b|credential|xero|2fa|\botp\b|totp|recovery code|bearer|cookie|\bsession|oauth|authoriz|\bauth\b|smtp|imap|signing|\bssn\b|social security|\bbank|routing|\biban\b|card number|\bcvv\b/i;
/** Money fields: the owner only (members also never see currency fields). */
export const MONEY_FIELD = /\$|\bprice|pricing|\bcost|amount|revenue|\bmrr\b|\barr\b|invoice|\bfees?\b|payment|\bpaid\b|\bcash\b|retainer|budget|\bspend|profit|margin|deal value|investment|\bltv\b|lifetime value|commission|salary|payroll|billing|\bquote|promo code/i;

export const isSecretField = (name: string): boolean => SECRET_FIELD.test(name);
export const isMoneyField = (f: Pick<SchemaField, 'name' | 'type'>): boolean => f.type === 'currency' || MONEY_FIELD.test(f.name);

interface LookupTable {
  key: string; id: string; about: string; aliases: string[]; defaults: string[];
  /** Money, contracts, content, team: the owner only. */
  ownerOnly?: boolean;
  /** Members: rows to drop (by field ID → value). */
  memberRowHidden?: (fields: Record<string, unknown>) => boolean;
}

const text = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : typeof v === 'object' ? String((v as any).name ?? (v as any).filename ?? (v as any).email ?? '') : String(v)).trim();
const ownerAgent = (v: unknown) => OWNER_ONLY.includes(text(v));

/** The tables chat agents can look up (the main Dulcy base). Anything else is refused. */
export const LOOKUP_TABLES: LookupTable[] = [
  { key: 'campaigns', id: 'tblAVAA6uBPaMj28P', about: 'Email campaigns (ID = the EmailBison campaign id, e.g. 607)', aliases: ['campaign', 'email campaigns'],
    defaults: ['Name', 'ID', 'Client', 'Campaign Status', 'Workflow Stage', 'Progress', 'Emails Sent', 'Unique Replies', 'Interested', 'Meetings Booked', 'Bounced', 'Bounced %', 'Total Leads Remaining', 'Lead List'] },
  { key: 'lead_lists', id: 'tblVOg9BkPOMmnitt', about: 'Lead lists', aliases: ['lead list', 'leadlists', 'lists', 'list'],
    defaults: ['File Name', 'Name of the Lead List', 'Client', 'Lead List Stage', 'QA Status', 'Processing Status', 'Final Lead Count', 'Number of leads', 'Which Campaign?', 'Source Type', 'Last Workflow Error'] },
  { key: 'clients', id: 'tblcjRBGJEWh5KgOt', about: 'Clients = EmailBison workspaces (Workspace IDs; ID = workspace id)', aliases: ['client', 'workspace ids', 'workspace id', 'workspaces', 'workspace'],
    defaults: ['Name', 'ID', 'Status', 'PM', 'Slack Channel', 'Cold Email', 'Calls Booked KPI (Client)', 'Calls Booked - Last 30 days', 'Total Interested Leads', 'Total Calls Booked', 'Campaigns'] },
  { key: 'emails', id: 'tblADFhWhTcLrl1UY', about: 'Prospect replies / conversations (one row per lead thread)', aliases: ['email', 'replies', 'reply', 'leads', 'prospects', 'conversations'],
    defaults: ['Leads Email', 'Leads Name', 'Company Name', 'Campaign Name', 'Lead Status', 'Pipeline Stage', 'Subject Line', 'Latest Reply', 'Workspace ID (Bison)', 'Latest Reply Time', 'Meeting Booked At', 'Date of Call Booked', 'Opportunity Status'] },
  { key: 'email_accounts', id: 'tblMSOBJ0wMgxSg4l', about: 'Sending inboxes (Email ID = EmailBison sender id)', aliases: ['email account', 'inboxes', 'inbox', 'senders', 'sender', 'mailboxes', 'accounts'],
    defaults: ['Email Account', 'Email ID', 'Workspace ID', 'Client', 'Status', 'email_status', 'Health Reason', 'warmup_score', 'email_daily_limit', 'emails_sent_count', 'bounced_count', 'Spam Protocol Stage', 'Domains'] },
  { key: 'domains', id: 'tblJHdcoT1x3vh3DN', about: 'Sending domains', aliases: ['domain'],
    defaults: ['Domain', 'Client / Workspace', 'Domain Provider', 'Inbox Provider', 'Purchase Status', 'Domain Health', 'Blacklist Status', 'Blacklist Count', 'Email Account Count', 'Average Warmup Score', 'Bounce Rate', 'Reply Rate', 'Renewal Date'] },
  { key: 'decisions', id: DECISIONS, about: 'Decision cards (Status New/Waiting = waiting on Alex)', aliases: ['decision', 'cards', 'approvals'],
    defaults: ['Title', 'Agent', 'Status', 'Client', 'Issue', 'Fix', 'Action', 'Decided By', 'Decided At', 'Result'],
    memberRowHidden: (f) => ownerAgent(f[DF.agent]) || /purchase/i.test(text(f[DF.action])) },
  { key: 'tasks', id: 'tblRBxm2N53331mIm', about: 'Airtable Tasks (team / client tasks)', aliases: ['task', 'todo'],
    defaults: ['Task Name', 'Client', 'Campaign', 'Assignee', 'Stage', 'Status', 'Priority', 'Due Date', 'Notes', 'Project Health', 'Last Updated'] },
  { key: 'activity_log', id: ACTIVITY, about: 'What the engine and agents did, one row per step', aliases: ['activity', 'activity log', 'log'],
    defaults: ['Event', 'When', 'Agent', 'Type', 'Details', 'Campaign', 'Lead List', 'Email Account', 'Client'],
    memberRowHidden: (f) => ownerAgent(f[AF.agent]) },
  { key: 'system_issues', id: ISSUES, about: "Riley's System Issues (failed / stuck jobs, n8n errors)", aliases: ['issues', 'issue', 'system issue', 'errors'],
    defaults: ['Title', 'Source', 'Status', 'Where', 'Error', 'Occurrences', 'Last Seen', 'Why', 'Fix', 'Fix Type'] },
  { key: 'onboarding', id: 'tbljhM1JmUwr99tu4', about: 'Client onboarding forms', aliases: ['onboarding form', 'onboardings'],
    defaults: ['Company Name', 'Full Name', 'Email Address', 'Workspace IDs', 'Website Link', 'What EXACTLY do you sell?', 'Who EXACTLY is your Target Market?', 'Onboarded when'] },
  { key: 'client_tasks', id: 'tblB97qvoidTSi9Vr', about: 'Client onboarding steps', aliases: ['client task'], defaults: [] },
  { key: 'client_meetings', id: 'tbldiv2czPkJ1zeQE', about: 'Client meetings (summaries, recordings)', aliases: ['meetings', 'client meeting'], defaults: [] },
  { key: 'client_notifications', id: 'tblwJK1VB7affamrz', about: 'Client portal notifications', aliases: ['notifications', 'client notification', 'portal notifications'], defaults: [] },
  { key: 'call_feedback', id: 'tbljJ0uWryVMuilXn', about: 'Sales call feedback', aliases: ['call feedback', 'calls'],
    defaults: ['lead', 'Client', 'Call Status', 'How was the call?', 'Notes', 'New Call Date', 'Call Made When', 'Link to sales call'] },
  { key: 'sales_data', id: 'tblmEyHVAXDRwPxN9', about: "Dulcy's sales opportunities (one per deal)", aliases: ['sales', 'deals', 'opportunities', 'pipeline'],
    defaults: ['Opportunity Name', 'Account/Company Name', 'Contact Name', 'Contact Email', 'Sales Pipeline Stage', 'Call Booked Date', 'Call Held Date', 'Deal Closed Date', 'Offer Amount (Revenue Closed)', 'Total Cash Collected', 'Loss Reason', 'Notes'] },
  { key: 'campaign_feedback', id: 'tblX4NisPYHJkpZYW', about: 'Campaign feedback', aliases: [], defaults: [] },
  { key: 'sequence_analytics', id: 'tblmHKxDLELPkj5xk', about: 'Per-step sequence analytics', aliases: [], defaults: [] },
  { key: 'email_analytics_overview', id: 'tblZkEi6qylqfOj9Z', about: 'Email analytics per client', aliases: ['analytics'], defaults: [] },
  { key: 'inbox_placement', id: 'tblGjv6A5r7md3kxX', about: 'Inbox placement tests', aliases: ['placement', 'inbox placement testing'], defaults: [] },
  { key: 'spam_queue', id: 'tblaJZ3ru2TOiHOOM', about: 'Spam remediation queue', aliases: ['spam remediation queue', 'spam'], defaults: [] },
  { key: 'reply_agent_settings', id: 'tbl5nmzPUcNEBSWxH', about: 'Dulcy Reply Agent settings per client', aliases: ['replier settings', 'reply agent'], defaults: [] },
  { key: 'reply_learning', id: 'tblSnh6YlMTOFSE8l', about: 'Reply learning (edits Alex made to drafts)', aliases: [], defaults: [] },
  { key: 'verification_performance', id: 'tblem2vNdX0hzHdxg', about: 'Verification performance by cohort', aliases: ['verification'], defaults: [] },
  { key: 'linkedin_campaigns', id: 'tbl7s4Q7ccNy5aSSW', about: 'LinkedIn campaigns', aliases: ['linkedin'], defaults: [] },
  { key: 'bison_campaign_settings', id: 'tbltzcefgnkb6AWR3', about: 'Email Bison campaign settings', aliases: ['email bison campaign settings', 'campaign settings'], defaults: [] },
  // Owner only: money, contracts, content, team.
  { key: 'client_invoices', id: 'tblxGQqMzeEu23iHi', about: 'Client invoices', aliases: ['invoices', 'invoice'], defaults: [], ownerOnly: true },
  { key: 'client_closed_deals', id: 'tblObFlCC7BrdaruO', about: "Clients' closed deals", aliases: ['closed deals'], defaults: [], ownerOnly: true },
  { key: 'contracts', id: 'tblFhsgZ970B44r1s', about: 'Contracts (Dulcy Sign)', aliases: ['contract'], defaults: [], ownerOnly: true },
  { key: 'client_intake', id: 'tbljivFOoUW2nZ6FN', about: 'New client intake (agreements)', aliases: ['new client intake', 'intake'], defaults: [], ownerOnly: true },
  { key: 'sales_goals', id: 'tbl9RIrdbapavGdI0', about: 'Sales goals', aliases: ['goals'], defaults: [], ownerOnly: true },
  { key: 'domain_purchases', id: 'tblU6OstDVWeuYBxL', about: 'Domain purchase requests', aliases: ['domain purchase requests', 'purchases'], defaults: [], ownerOnly: true },
  { key: 'content', id: 'tblcSzvicm3wivvhh', about: 'Content channels (videos, scripts)', aliases: ['content channels', 'videos'], defaults: [], ownerOnly: true },
  { key: 'content_clips', id: 'tblg1Tj9atyxN0piT', about: 'Content clips', aliases: ['clips'], defaults: [], ownerOnly: true },
  { key: 'content_distribution', id: 'tblDWJrmIcBJDykIP', about: 'Content distribution', aliases: ['distribution'], defaults: [], ownerOnly: true },
  { key: 'team_check_ins', id: 'tblg8bhXMK7uPiHn6', about: 'Team check-ins', aliases: ['check ins', 'check-ins'], defaults: [], ownerOnly: true },
  { key: 'documents', id: 'tblwo2vuDBBdOHFsz', about: 'Client documents', aliases: ['document', 'docs'], defaults: [], ownerOnly: true },
];

/** Tables the snapshot may not have: the engine's own field IDs, with their Airtable names. */
export const ENGINE_TABLES: SchemaTable[] = [
  { id: DECISIONS, name: 'Decisions', primaryFieldId: DF.title, fields: [
    ['title', 'Title'], ['agent', 'Agent'], ['status', 'Status'], ['client', 'Client'], ['issue', 'Issue'], ['checked', 'Checked'], ['fix', 'Fix'], ['details', 'Details'],
    ['action', 'Action'], ['actionInput', 'Action Input'], ['decidedBy', 'Decided By'], ['decidedAt', 'Decided At'], ['result', 'Result'],
  ].map(([k, n]) => ({ id: (DF as Record<string, string>)[k], name: n, type: 'singleLineText' })) },
  { id: ACTIVITY, name: 'Activity Log', primaryFieldId: AF.event, fields: [
    ['event', 'Event'], ['when', 'When'], ['agent', 'Agent'], ['type', 'Type'], ['details', 'Details'], ['campaign', 'Campaign'], ['leadList', 'Lead List'],
    ['emailAccount', 'Email Account'], ['client', 'Client'], ['jobId', 'Job ID'], ['bisonCampaignId', 'Bison Campaign ID'],
  ].map(([k, n]) => ({ id: (AF as Record<string, string>)[k], name: n, type: ['campaign', 'leadList', 'emailAccount', 'client'].includes(k) ? 'multipleRecordLinks' : 'singleLineText' })) },
  { id: ISSUES, name: 'System Issues', primaryFieldId: IF.title, fields: [
    ['title', 'Title'], ['source', 'Source'], ['status', 'Status'], ['where', 'Where'], ['error', 'Error'], ['occurrences', 'Occurrences'], ['firstSeen', 'First Seen'],
    ['lastSeen', 'Last Seen'], ['why', 'Why'], ['fix', 'Fix'], ['fixType', 'Fix Type'], ['details', 'Details'], ['appliedAt', 'Applied At'], ['result', 'Result'],
  ].map(([k, n]) => ({ id: (IF as Record<string, string>)[k], name: n, type: k === 'occurrences' ? 'number' : 'singleLineText' })) },
];

/** Airtable's schema shape (live: options; snapshot: config) → ours. Pure. */
export function normalizeSchema(raw: any[]): SchemaTable[] {
  return (raw ?? []).filter((t) => t?.id && Array.isArray(t.fields)).map((t) => ({
    id: String(t.id), name: String(t.name ?? ''), primaryFieldId: String(t.primaryFieldId ?? t.fields[0]?.id ?? ''),
    fields: t.fields.map((f: any) => {
      const o = f.options ?? f.config ?? {};
      return { id: String(f.id), name: String(f.name ?? ''), type: String(f.type ?? ''), ...(o.linkedTableId ? { linkedTableId: String(o.linkedTableId) } : {}), ...(o.result?.type ? { resultType: String(o.result.type) } : {}) };
    }),
  }));
}

const SCHEMA_MS = 30 * 60_000;
let schemaCache: { at: number; tables: SchemaTable[]; source: string } | null = null;
export function _resetLookupSchema(): void { schemaCache = null; }

/** The base schema: Airtable's schema read (cached 30 min), else the repo snapshot; the engine's extra tables added. */
export async function loadSchema(at: LookupAirtable, knowledgeDir: string, now = Date.now()): Promise<{ tables: SchemaTable[]; source: string }> {
  if (schemaCache && now - schemaCache.at < SCHEMA_MS) return schemaCache;
  let tables: SchemaTable[] = []; let source = '';
  if (typeof at.tables === 'function') {
    try { tables = normalizeSchema(await at.tables()); source = 'live schema'; } catch { tables = []; }
  }
  if (!tables.length) {
    try { tables = normalizeSchema(JSON.parse(fs.readFileSync(path.join(knowledgeDir, 'airtable/schema/dulcy-base.schema.json'), 'utf8')).tables); source = 'schema snapshot'; } catch { tables = []; }
  }
  for (const x of ENGINE_TABLES) if (!tables.some((t) => t.id === x.id)) tables.push(x);
  schemaCache = { at: now, tables, source: source || 'engine field maps' };
  return schemaCache;
}

const norm = (x: string) => String(x ?? '').toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();

/** The registry entry for a table name / key / alias / ID. Pure. */
export function findLookupTable(name: string): LookupTable | null {
  const n = norm(name);
  if (!n) return null;
  return LOOKUP_TABLES.find((t) => t.id === name || norm(t.key) === n || t.aliases.some((a) => norm(a) === n))
    ?? LOOKUP_TABLES.find((t) => norm(t.key).startsWith(n) || n.startsWith(norm(t.key))) ?? null;
}

export interface LookupUser { owner: boolean }

/** Which fields this person may see in this table. Pure. */
export function allowedField(f: SchemaField, u: LookupUser): 'ok' | 'secret' | 'money' {
  if (isSecretField(f.name)) return 'secret';
  if (!u.owner && isMoneyField(f)) return 'money';
  return 'ok';
}

export const esc = (s: string) => String(s).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const ref = (f: SchemaField) => `{${f.name}}`;
const NUMERIC = new Set(['number', 'autoNumber', 'count', 'currency', 'percent', 'rating', 'duration']);
export const isNumeric = (f: SchemaField) => NUMERIC.has(f.type) || (['formula', 'rollup'].includes(f.type) && f.resultType === 'number');
const isMulti = (f: SchemaField) => ['multipleRecordLinks', 'multipleLookupValues', 'multipleSelects', 'multipleCollaborators', 'multipleAttachments'].includes(f.type);
const SEARCHABLE = new Set(['singleLineText', 'multilineText', 'richText', 'email', 'url', 'phoneNumber', 'singleSelect', 'multipleSelects', 'multipleRecordLinks', 'multipleLookupValues', 'formula', 'rollup', 'autoNumber', 'number']);

/** One field_equals condition as an Airtable formula. Pure. */
export function equalsFormula(f: SchemaField, value: unknown): string {
  if (f.type === 'checkbox') return /^(true|yes|1|checked)$/i.test(String(value)) ? `${ref(f)}` : `NOT(${ref(f)})`;
  const v = String(value ?? '').trim();
  if (isNumeric(f) && v !== '' && Number.isFinite(Number(v))) return `${ref(f)}=${Number(v)}`;
  if (isMulti(f) || f.type === 'formula' || f.type === 'rollup') return `FIND('${esc(v.toLowerCase())}',LOWER(${ref(f)}&''))`;
  return `LOWER(TRIM(${ref(f)}&''))='${esc(v.toLowerCase())}'`;
}

/** Every search word must appear in one of the fields (case-insensitive). Pure. */
export function searchFormula(fields: SchemaField[], search: string): string {
  const words = String(search ?? '').toLowerCase().split(/\s+/).map((w) => w.trim()).filter(Boolean).slice(0, 5);
  if (!words.length || !fields.length) return '';
  const hay = `LOWER(${fields.map((f) => `${ref(f)}&''`).join("&' '&")})`;
  return words.length === 1 ? `FIND('${esc(words[0])}',${hay})` : `AND(${words.map((w) => `FIND('${esc(w)}',${hay})`).join(',')})`;
}

const MAX_ROWS = 50;
const VALUE_CAP = 600;
const ANSWER_CAP = 10_000;
/** Paging reaches at most this many rows into one listing. */
const MAX_PAGED = 1000;

export interface LookupInput {
  table?: string; search?: string; field_equals?: Record<string, unknown>; record_id?: string; fields?: string[];
  sort_field?: string; sort_desc?: boolean; limit?: number; list_fields?: boolean; page?: number;
}

export const fieldByName = (t: SchemaTable, name: string): SchemaField | undefined => {
  const n = norm(name);
  return t.fields.find((f) => f.name === name) ?? t.fields.find((f) => norm(f.name) === n) ?? t.fields.find((f) => f.id === name);
};

/** The tables this person may look up (for the tool's description and "unknown table"). */
export const tablesFor = (u: LookupUser) => LOOKUP_TABLES.filter((t) => u.owner || !t.ownerOnly).map((t) => `${t.key} (${t.about})`);

/** A value as plain, short text / number / list. */
function plainValue(v: unknown, f: SchemaField): unknown {
  if (v === undefined || v === null) return null;
  if (f.type === 'multipleAttachments') return (v as any[]).map((a) => a?.filename ?? 'file');
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' && x ? text(x) : x)).slice(0, 30);
  if (typeof v === 'object') return text(v);
  if (typeof v === 'string') return v.length > VALUE_CAP ? `${v.slice(0, VALUE_CAP)}…` : v;
  return v;
}

/** airtable_lookup: read-only lookup of one known table. Throws a plain message the agent can act on. */
export async function airtableLookup(at: LookupAirtable, knowledgeDir: string, u: LookupUser, input: LookupInput): Promise<{ source: string; note: string; data: any }> {
  const reg = findLookupTable(String(input.table ?? ''));
  if (!reg || (reg.ownerOnly && !u.owner)) {
    throw new Error(`${reg ? `${reg.key} is owner-only.` : `Unknown table "${String(input.table ?? '')}".`} Tables you can look up: ${tablesFor(u).join('; ')}`);
  }
  const { tables, source } = await loadSchema(at, knowledgeDir);
  const t = tables.find((x) => x.id === reg.id);
  if (!t) throw new Error(`the schema of ${reg.key} is not available right now`);
  const ok = (f: SchemaField) => allowedField(f, u) === 'ok';
  const hiddenNames = t.fields.filter((f) => !ok(f)).map((f) => `${f.name} (${allowedField(f, u) === 'secret' ? 'secret' : 'owner only'})`);

  if (input.list_fields) {
    return {
      source: `${t.name}`, note: `${t.fields.filter(ok).length} fields`,
      data: { table: reg.key, airtable_table: t.name, schema: source, primary: t.fields.find((f) => f.id === t.primaryFieldId)?.name ?? '', fields: t.fields.filter(ok).map((f) => ({ name: f.name, type: f.type })), hidden_fields: hiddenNames.length },
    };
  }

  // Fields to return: the requested ones, else the primary + the table's useful defaults (≈12).
  const unknown: string[] = []; const refused: string[] = [];
  const want: SchemaField[] = [];
  const add = (f?: SchemaField) => { if (f && ok(f) && !want.includes(f)) want.push(f); };
  if (Array.isArray(input.fields) && input.fields.length) {
    for (const n of input.fields.slice(0, 40).map(String)) {
      const f = fieldByName(t, n);
      if (!f) unknown.push(n); else if (!ok(f)) refused.push(`${f.name} (${allowedField(f, u) === 'secret' ? 'secret: never shown' : 'owner only'})`); else add(f);
    }
    if (!want.length && !refused.length) add(t.fields.find((f) => f.id === t.primaryFieldId));
  } else {
    add(t.fields.find((f) => f.id === t.primaryFieldId));
    for (const n of reg.defaults) add(fieldByName(t, n));
    for (const f of t.fields) { if (want.length >= 12) break; if (f.type !== 'button' && !/copy$/i.test(f.name)) add(f); }
  }

  // The filter (Airtable formula by field names).
  const parts: string[] = [];
  if (input.record_id) {
    if (!/^rec[A-Za-z0-9]{14}$/.test(String(input.record_id))) throw new Error('record_id must look like rec + 14 letters/digits');
    parts.push(`RECORD_ID()='${input.record_id}'`);
  }
  for (const [name, value] of Object.entries(input.field_equals ?? {}).slice(0, 5)) {
    const f = fieldByName(t, name);
    if (!f) { unknown.push(name); continue; }
    if (!ok(f)) throw new Error(`${f.name} cannot be used: ${allowedField(f, u) === 'secret' ? 'it is a secret field' : 'it is owner-only'}`);
    parts.push(equalsFormula(f, value));
  }
  if (unknown.length && !want.length) throw new Error(`No field named ${unknown.map((x) => `"${x}"`).join(', ')} in ${t.name}. Use list_fields: true to see the field names.`);
  if (Object.keys(input.field_equals ?? {}).length && !parts.length && !input.record_id) {
    throw new Error(`No field named ${unknown.map((x) => `"${x}"`).join(', ')} in ${t.name}. Use list_fields: true to see the field names.`);
  }
  if (input.search && String(input.search).trim()) {
    const pool: SchemaField[] = [];
    for (const f of [t.fields.find((x) => x.id === t.primaryFieldId), ...want, ...reg.defaults.map((n) => fieldByName(t, n))]) {
      if (f && ok(f) && SEARCHABLE.has(f.type) && !pool.includes(f)) pool.push(f);
    }
    parts.push(searchFormula(pool.slice(0, 20), String(input.search)));
  }
  const formula = parts.filter(Boolean).length > 1 ? `AND(${parts.filter(Boolean).join(',')})` : parts.filter(Boolean)[0] ?? '';

  const limit = Math.min(MAX_ROWS, Math.max(1, Math.trunc(Number(input.limit) || 10)));
  // Paging (Alex 2026-12-03: Echo could not get past the first rows of Twenty West's 253 replies, so it lost row ids).
  const page = Math.min(Math.max(1, Math.trunc(Number(input.page) || 1)), Math.floor(MAX_PAGED / limit));
  const skip = (page - 1) * limit;
  const sortF = input.sort_field ? fieldByName(t, String(input.sort_field)) : undefined;
  if (input.sort_field && (!sortF || !ok(sortF))) throw new Error(`cannot sort by "${input.sort_field}"`);
  // Members: also read the fields the row rule needs (then dropped if not asked for).
  const ruleIds = !u.owner && reg.memberRowHidden ? (reg.id === DECISIONS ? [DF.agent, DF.action] : reg.id === ACTIVITY ? [AF.agent] : []) : [];
  const ids = [...new Set([...want.map((f) => f.id), ...ruleIds])];
  let rows: AirtableRecord[] = await at.list(t.id, formula, ids, skip + limit + 1, sortF ? { sortField: sortF.id, sortDesc: input.sort_desc === true } : {});
  if (!u.owner && reg.memberRowHidden) rows = rows.filter((r) => !reg.memberRowHidden!(r.fields));
  const more = rows.length > skip + limit;
  rows = rows.slice(skip, skip + limit);

  // Linked records: their names instead of record IDs (tables this person may look up; ≤ 3 fields, ≤ 60 ids each).
  const names = new Map<string, string>();
  const links = want.filter((f) => f.type === 'multipleRecordLinks' && f.linkedTableId).slice(0, 3);
  for (const f of links) {
    const lreg = LOOKUP_TABLES.find((x) => x.id === f.linkedTableId);
    const lt = tables.find((x) => x.id === f.linkedTableId);
    const prim = lt?.fields.find((x) => x.id === lt.primaryFieldId);
    if (!lreg || (lreg.ownerOnly && !u.owner) || !lt || !prim || !ok(prim)) continue;
    const recIds = [...new Set(rows.flatMap((r) => (Array.isArray(r.fields[f.id]) ? r.fields[f.id] as unknown[] : [])).map(String).filter((x) => /^rec[A-Za-z0-9]{14}$/.test(x)))].slice(0, 60);
    if (!recIds.length) continue;
    try {
      const got = await at.list(lt.id, `OR(${recIds.map((x) => `RECORD_ID()='${x}'`).join(',')})`, [prim.id], recIds.length);
      for (const g of got) names.set(g.id, text(g.fields[prim.id]));
    } catch { /* ids stay */ }
  }

  const out = rows.map((r) => {
    const o: Record<string, unknown> = { record_id: r.id };
    for (const f of want) {
      const v = r.fields[f.id];
      o[f.name] = f.type === 'multipleRecordLinks' && Array.isArray(v) ? v.map((x) => names.get(String(x)) ?? x).slice(0, 30) : plainValue(v, f);
    }
    return o;
  });
  // The whole answer is kept short: rows are dropped from the end until it fits.
  let cut = false;
  while (out.length > 1 && JSON.stringify(out).length > ANSWER_CAP) { out.pop(); cut = true; }
  const next = more && !cut && (page + 1) * limit <= MAX_PAGED ? page + 1 : undefined;
  return {
    source: `${t.name}`, note: `${out.length} row${out.length === 1 ? '' : 's'}${more || cut ? ' (more exist)' : ''}`,
    data: {
      table: reg.key, airtable_table: t.name, rows: out, count: out.length, more: more || cut, page,
      ...(next ? { next_page: next } : {}),
      ...(cut ? { hint: 'answer too long: ask for fewer fields (e.g. only Leads Name, Leads Email, Company Name) to get the whole page' } : {}),
      ...(unknown.length ? { unknown_fields: unknown, hint: 'use list_fields: true for the field names' } : {}),
      ...(refused.length ? { not_shown: refused } : {}),
    },
  };
}

/** The tool definition (input schema) for the chat. */
export const AIRTABLE_LOOKUP_TOOL = {
  name: 'airtable_lookup',
  description: "Read ANY known table of Dulcy's Airtable base by name (read-only): campaigns, lead_lists, clients (Workspace IDs), emails (replies/prospect threads), email_accounts (inboxes), domains, decisions, tasks, activity_log, system_issues, onboarding, call_feedback, sales_data, client_meetings, client_notifications, and more. Find rows by words in any text field (search), by exact field values (field_equals, e.g. {\"ID\": 607} on campaigns, {\"Email Account\": \"x@y.com\"} on email_accounts), or by record_id. Ask for any fields by their Airtable name (fields); default = the main ~12. list_fields: true lists the table's field names. Secret fields (keys, passwords, logins) are never shown. Use it whenever a narrow tool does not have what you need.",
  input_schema: {
    type: 'object',
    properties: {
      table: { type: 'string', description: 'Table name, e.g. campaigns, lead_lists, clients, emails, email_accounts, domains, decisions, tasks, activity_log' },
      search: { type: 'string', description: 'Words that must appear in the row (any text field, case-insensitive)' },
      field_equals: { type: 'object', description: 'Field name → value it must equal (numbers for number fields, e.g. {"ID": 607}; linked fields match by contained name)', additionalProperties: { type: ['string', 'number', 'boolean'] } },
      record_id: { type: 'string', description: 'One Airtable record id (rec…)' },
      fields: { type: 'array', items: { type: 'string' }, description: 'Airtable field names to return' },
      sort_field: { type: 'string' }, sort_desc: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10' },
      page: { type: 'integer', minimum: 1, description: 'Page of the listing (same filter, sort and limit): next_page in the answer. Walk every row of a long list (e.g. all of one client\'s replies) page by page; ask for few fields so each page fits.' },
      list_fields: { type: 'boolean', description: 'Only list the field names and types' },
    },
    required: ['table'], additionalProperties: false,
  },
} as const;
