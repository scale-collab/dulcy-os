// The old Softr portal's files in the new portal (Alex, 2026-11-30: "tell clients tonight that everything is moved").
//
// Where the old files live (read 2026-11-30 with the Softr tools, read only, app "Dulcy - Client Portal"): the Softr
// pages read Airtable attachment fields in place. Softr kept no files of its own. Three fields hold every file a client saw:
//   - Documents (tblwo2vuDBBdOHFsz) → Attachments, per client by "Workspace IDs" (the "Documents / Info" page; case
//     studies, proof, scripts). "Internal?" rows were never meant for the client.
//   - Client Tasks (tblB97qvoidTSi9Vr) → Attachments, per client by "Client" (the "Tasks Requested" page).
//   - Onboarding (tbljhM1JmUwr99tu4) → the prospect list question (fldMS7UQ2JXlfxHlH), the client's own record
//     (the "Onboarding Form" page).
// (Workspace IDs has no attachment field.) The new portal reads the same fields IN PLACE (portal.ts: documents, tasks,
// onboarding); nothing is copied. This file is the one-time check that every one of those files shows for the RIGHT
// client (the CLI's portal-files-check), plus HQ's client-page list and the agents' read of the Documents rows.
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import type { HqUser } from './auth.js';
import { groupWorkspaces } from './clients.js';
import { DOC, ONB_CLIENT, T, TASK } from './portalFields.js';
import { cachedWs, groupName, groupOf, portalRoute } from './portal.js';
import { val } from '../agents/emailsFields.js';

/** The Onboarding prospect-list question (an attachment field; portalFields.ts ONBOARDING_EDITABLE key prospectList). */
export const ONB_FILES = 'fldMS7UQ2JXlfxHlH';
const REC = /^rec[A-Za-z0-9]{14}$/;
const recIds = (x: unknown): string[] => (Array.isArray(x) ? x : x ? [x] : []).map((y: any) => (typeof y === 'string' ? y : y?.id)).filter((y): y is string => typeof y === 'string' && REC.test(y));
const attachments = (x: unknown): { name: string; href: string; type: string; size: number }[] =>
  (Array.isArray(x) ? x : []).map((a: any) => ({ name: String(a?.filename ?? 'File'), href: String(a?.url ?? ''), type: String(a?.type ?? ''), size: Number(a?.size ?? 0) }));

export type OldSource = 'documents' | 'tasks' | 'onboarding';
export interface OldFiles { documents: AirtableRecord[]; tasks: AirtableRecord[]; onboarding: AirtableRecord[] }

/** Every row of the three tables that holds a file (fields named; no other field is read). */
export async function readOldFiles(at: Pick<HqAirtable, 'list'>): Promise<OldFiles> {
  const [documents, tasks, onboarding] = await Promise.all([
    at.list(T.documents, `{Attachments}!=''`, [DOC.title, DOC.attachments, DOC.client, DOC.internal], 5000),
    at.list(T.tasks, `{Attachments}!=''`, [TASK.name, TASK.attachments, TASK.client], 5000),
    at.list(T.onboarding, `NOT({Do you have a list of prospects/old leads that you'd like for us to start with?}='')`, [ONB_FILES, ONB_CLIENT], 5000),
  ]);
  return { documents, tasks, onboarding };
}

/** One file nobody can be matched to (listed for Alex). */
export interface Unmatched { source: OldSource; rec: string; title: string; files: string[]; why: string }
/** Per client: files found in the old portal's fields vs shown by the new portal. */
export interface ClientFiles {
  client: string; rec: string; active: boolean;
  old: Record<OldSource, number> & { total: number };
  /** Documents marked "Internal?": never shown to the client (old portal or new). */
  internal: number;
  shown: Record<OldSource, number> & { total: number };
  /** Old files the new portal does not show (names), for Alex. */
  missing: string[];
}
export interface FilesCheck { clients: ClientFiles[]; unmatched: Unmatched[]; totals: { old: number; shown: number; internal: number; unmatched: number } }

const LINK: Record<OldSource, string> = { documents: DOC.client, tasks: TASK.client, onboarding: ONB_CLIENT };
const FILES: Record<OldSource, string> = { documents: DOC.attachments, tasks: TASK.attachments, onboarding: ONB_FILES };
const TITLE: Record<OldSource, (r: AirtableRecord) => string> = {
  documents: (r) => val(r.fields[DOC.title]) || 'Document', tasks: (r) => val(r.fields[TASK.name]) || 'Task', onboarding: () => 'Onboarding: prospect list',
};

/**
 * Which client group each old row belongs to: its client link, all of it inside ONE group (the portal's own rule:
 * a row linked to two clients is nobody's). Pure.
 */
export function attribute(ws: AirtableRecord[], old: OldFiles): { byGroup: Map<number, { source: OldSource; row: AirtableRecord }[]>; unmatched: Unmatched[]; groups: AirtableRecord[][] } {
  const groups = groupWorkspaces(ws);
  const byRec = new Map<string, number>();
  groups.forEach((g, i) => g.forEach((w) => byRec.set(w.id, i)));
  const byGroup = new Map<number, { source: OldSource; row: AirtableRecord }[]>();
  const unmatched: Unmatched[] = [];
  for (const source of ['documents', 'tasks', 'onboarding'] as const) {
    for (const row of old[source]) {
      const files = attachments(row.fields[FILES[source]]);
      if (!files.length) continue;
      const links = recIds(row.fields[LINK[source]]);
      const marks = new Set(links.map((id) => byRec.get(id) ?? -1));
      const why = !links.length ? 'no client linked' : marks.has(-1) ? 'linked to a record that is not in Workspace IDs' : marks.size > 1 ? 'linked to two clients' : '';
      if (why) { unmatched.push({ source, rec: row.id, title: TITLE[source](row), files: files.map((f) => f.name), why }); continue; }
      const g = [...marks][0];
      byGroup.set(g, [...(byGroup.get(g) ?? []), { source, row }]);
    }
  }
  return { byGroup, unmatched, groups };
}

const client = (rec: string): HqUser => ({ id: 0, email: 'portal-files-check@dulcy.io', name: 'portal-files-check', role: 'client', clientRec: rec });
/** What the new portal shows this client: its Documents, Tasks and Onboarding pages, through the portal's own code. */
async function shownFiles(at: Pick<HqAirtable, 'list' | 'get'>, rec: string): Promise<Record<OldSource, string[]>> {
  const get = async (word: string) => { const r = await portalRoute(at, client(rec), `/${word}`); return r.status === 200 ? (r.body as any) : null; };
  const [d, t, o] = await Promise.all([get('documents'), get('tasks'), get('onboarding')]);
  const names = (rows: any[] | undefined) => (rows ?? []).flatMap((x) => (x.files ?? []).map((f: any) => String(f.name)));
  return {
    documents: names(d?.documents), tasks: names(t?.tasks),
    onboarding: names((o?.fields ?? []).filter((f: any) => f.kind === 'files')),
  };
}

const isActive = (g: AirtableRecord[]) => g.some((w) => /^active$/i.test(val(w.fields.Status)));

/**
 * The one-time check (CLI portal-files-check): per client, old files found vs shown by the new portal, and every
 * file whose client cannot be matched. `only` = one client (any record of its group). Read only.
 */
export async function portalFilesCheck(at: Pick<HqAirtable, 'list' | 'get'>, only?: string): Promise<FilesCheck> {
  const [ws, old] = await Promise.all([cachedWs(at), readOldFiles(at)]);
  const a = attribute(ws, old);
  const want = only ? groupOf(ws, only) : null;
  if (only && !want) throw new Error(`${only} is not a client in Workspace IDs`);
  const clients: ClientFiles[] = [];
  for (const [i, rows] of [...a.byGroup].sort((x, y) => groupName(a.groups[x[0]]).localeCompare(groupName(a.groups[y[0]])))) {
    const g = a.groups[i];
    if (want && g[0].id !== want[0].id) continue;
    const oldNames: Record<OldSource, string[]> = { documents: [], tasks: [], onboarding: [] };
    let internal = 0;
    for (const { source, row } of rows) {
      const names = attachments(row.fields[FILES[source]]).map((f) => f.name);
      if (source === 'documents' && row.fields[DOC.internal] === true) { internal += names.length; continue; }
      oldNames[source].push(...names);
    }
    const shown = await shownFiles(at, g[0].id);
    const missing: string[] = [];
    for (const s of ['documents', 'tasks', 'onboarding'] as const) {
      const left = [...shown[s]];
      for (const n of oldNames[s]) { const k = left.indexOf(n); if (k >= 0) left.splice(k, 1); else missing.push(`${s}: ${n}`); }
    }
    const count = (x: Record<OldSource, string[]>) => ({ documents: x.documents.length, tasks: x.tasks.length, onboarding: x.onboarding.length, total: x.documents.length + x.tasks.length + x.onboarding.length });
    clients.push({ client: groupName(g), rec: g[0].id, active: isActive(g), old: count(oldNames), internal, shown: count(shown), missing });
  }
  const unmatched = want ? [] : a.unmatched;
  return {
    clients, unmatched,
    totals: { old: clients.reduce((s, c) => s + c.old.total, 0), shown: clients.reduce((s, c) => s + c.shown.total, 0), internal: clients.reduce((s, c) => s + c.internal, 0), unmatched: unmatched.reduce((s, u) => s + u.files.length, 0) },
  };
}

/** The check as plain lines (the CLI prints these). Pure. */
export function filesCheckText(r: FilesCheck): string[] {
  const out = [`Old portal files (Documents, Client Tasks, Onboarding attachments; read in place, nothing copied): ${r.totals.old} for clients, ${r.totals.shown} shown in the new portal, ${r.totals.internal} internal (never shown to the client), ${r.totals.unmatched} with no matching client.`, ''];
  for (const c of r.clients) {
    const ok = c.missing.length === 0;
    out.push(`${ok ? 'OK  ' : 'MISS'} ${c.client}${c.active ? '' : ' (inactive)'} [${c.rec}]: old ${c.old.total} (documents ${c.old.documents}, tasks ${c.old.tasks}, onboarding ${c.old.onboarding}) · shown ${c.shown.total}${c.internal ? ` · internal ${c.internal}` : ''}`);
    for (const m of c.missing) out.push(`       not shown: ${m}`);
  }
  if (r.unmatched.length) {
    out.push('', 'No client matched (fix the client link on the record, then run this again):');
    for (const u of r.unmatched) out.push(`  ${u.source} ${u.rec} "${u.title}": ${u.why} · ${u.files.join(', ')}`);
  }
  return out;
}

// ---------- HQ's client page and the agents ----------
export interface StaffDoc { key: string; title: string; details: string; by: 'client' | 'dulcy'; internal: boolean; updated: string; files: { name: string; href: string }[] }
const DOC_READ = [DOC.title, DOC.description, DOC.attachments, DOC.client, DOC.uploadedBy, DOC.internal, DOC.modified];
const txt = (x: unknown): string => (Array.isArray(x) ? x.map(txt).filter(Boolean).join(', ') : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? '') : String(x)).trim();

/** The Documents rows of one client group (every link inside the group; internal ones too, marked). Fresh read. */
export async function groupDocuments(at: Pick<HqAirtable, 'list'>, group: AirtableRecord[]): Promise<AirtableRecord[]> {
  const ids = new Set(group.map((w) => w.id));
  const names = group.map((w) => val(w.fields.Name)).filter((x) => /^[^"\\\n\r]{1,120}$/.test(x));
  const narrow = names.length === group.length && names.length ? `,OR(${names.map((x) => `FIND(${JSON.stringify(x)},ARRAYJOIN({Workspace IDs}))`).join(',')})` : '';
  const rows = await at.list(T.documents, `AND({Workspace IDs}!=''${narrow})`, DOC_READ, 3000);
  return rows.filter((r) => { const l = recIds(r.fields[DOC.client]); return l.length > 0 && l.every((x) => ids.has(x)); });
}

/** HQ client page (owner and members): the client's Documents rows, newest first. */
export async function staffDocuments(at: Pick<HqAirtable, 'list'>, rec: string): Promise<StaffDoc[] | null> {
  const g = groupOf(await cachedWs(at), rec);
  if (!g) return null;
  return (await groupDocuments(at, g)).map((d) => ({
    key: d.id, title: val(d.fields[DOC.title]) || 'Document', details: txt(d.fields[DOC.description]),
    by: val(d.fields[DOC.uploadedBy]) === 'Client' ? 'client' as const : 'dulcy' as const, internal: d.fields[DOC.internal] === true,
    updated: val(d.fields[DOC.modified]), files: attachments(d.fields[DOC.attachments]).filter((f) => /^https:\/\//.test(f.href)).map((f) => ({ name: f.name, href: f.href })),
  })).sort((a, b) => b.updated.localeCompare(a.updated));
}

/**
 * What Atlas's plan and Scribe's copy read (clientDocsAgent.ts): the client's Documents rows as text (title, the
 * description, which holds the case study's summary, and the file names). Client facts of THIS client only. Pure.
 */
export function documentsText(rows: AirtableRecord[], maxChars: number): string {
  const out: string[] = []; let left = maxChars;
  const sorted = [...rows].sort((a, b) => val(b.fields[DOC.modified]).localeCompare(val(a.fields[DOC.modified])));
  for (const d of sorted) {
    if (left < 120) break;
    const files = attachments(d.fields[DOC.attachments]).map((f) => f.name);
    const head = `## ${val(d.fields[DOC.title]) || 'Document'} (client document${d.fields[DOC.internal] === true ? ', internal' : ''}${files.length ? `; files: ${files.join(', ')}` : ''})`;
    const body = txt(d.fields[DOC.description]);
    const t = `${head}\n${body}`.slice(0, left);
    left -= t.length;
    out.push(t);
  }
  return out.join('\n\n');
}
