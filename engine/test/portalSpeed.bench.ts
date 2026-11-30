// Portal load times against a fake Airtable with realistic latency (2026-11-30, Alex's portal walkthrough round 1:
// "Onboarding answers took 10+ s"). Not part of `npm test` (the file name is not *.test.ts). Run:
//   cd engine && npx tsc -p tsconfig.json && node dist/test/portalSpeed.bench.js
// The fake behaves like the real client: one request start every 220 ms for the whole process (the pacer),
// ~300 ms per answer, 100 records per page, pages one after another (each needs the last one's offset).
// A formula that names one client (its EmailBison IDs or its record names) gets only that client's rows.
import { WORKSPACES, XF } from '../src/hq/inbox.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import * as portal from '../src/hq/portal.js';
import { CF, DEAL, DOC, EAO, INV, LAO, LIC, MEET, NOTE, ONB_CLIENT, T, TASK, WS_LOGINS } from '../src/hq/portalFields.js';
import type { AirtableRecord } from '../src/providers/airtable.js';

const GAP = 220, LATENCY = 300, PAGE = 100;
const CLIENTS = ['Twenty West Media', 'Bolt Legal', 'Acme Dental', 'Northwind Partners', 'Blue Harbor', 'Dulcy'];
const rec = (tag: string) => `rec${(tag.replace(/[^A-Za-z0-9]/g, '') + '0'.repeat(14)).slice(0, 14)}`;
const wsRec = (i: number) => rec(`WS${i}`);
const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();

type Row = AirtableRecord & { owner: number };
const tables: Record<string, Row[]> = {};
const add = (t: string, owner: number, fields: Record<string, unknown>) => { (tables[t] ??= []).push({ id: rec(`${t.slice(3, 7)}${tables[t]?.length ?? 0}x${owner}`), owner, fields }); };
function seed() {
  // 139 Workspace IDs rows: the 6 clients + 133 old / internal ones.
  for (let i = 0; i < 139; i++) {
    const c = i < CLIENTS.length;
    tables[WORKSPACES] ??= [];
    tables[WORKSPACES].push({ id: wsRec(i), owner: c ? i : -1, fields: { Name: c ? CLIENTS[i] : `Old client ${i}`, Status: c ? 'Active' : 'Inactive', 'Client Type': 'Paying', ID: String(100 + i), 'Cold Email': c, Onboarding: c ? [rec(`Onb${i}`)] : [], Onboarding_form_submitted: c, [WS_LOGINS]: c ? `login ${i}` : '' } });
  }
  const per = (t: string, total: number, make: (o: number, k: number) => Record<string, unknown>) => { for (let k = 0; k < total; k++) { const o = k % CLIENTS.length; add(t, o, make(o, k)); } };
  per(CAMPAIGNS_T, 400, (o, k) => ({ [KF.name]: `Campaign ${k}`, [KF.status]: k % 3 ? 'Completed' : 'Active', [KF.client]: [wsRec(o)], [KF.sent]: 1000 }));
  per(EMAILS, 1500, (o, k) => ({ [EF.leadName]: `Lead ${k}`, [EF.workspace]: String(100 + o), [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(k % 300), [EF.clientHandling]: true, ...(k % 5 ? {} : { [XF.meetingBookedAt]: ago(k % 200) }) }));
  per(T.tasks, 200, (o, k) => ({ [TASK.name]: `Task ${k}`, [TASK.stage]: 'New Task', [TASK.client]: [wsRec(o)] }));
  per(T.documents, 150, (o, k) => ({ [DOC.title]: `Doc ${k}`, [DOC.client]: [wsRec(o)] }));
  per(T.meetings, 100, (o, k) => ({ [MEET.title]: `Meeting ${k}`, [MEET.client]: [wsRec(o)], [MEET.date]: ago(k) }));
  per(T.invoices, 300, (o, k) => ({ [INV.id]: `INV-${k}`, [INV.status]: 'Paid', [INV.client]: [wsRec(o)] }));
  per(T.notifications, 500, (o, k) => ({ [NOTE.title]: `Note ${k}`, [NOTE.client]: [wsRec(o)] }));
  per(T.callFeedback, 300, (o, k) => ({ [CF.lead]: rec(`x${k}`), [CF.status]: 'Qualified' }));
  per(T.closedDeals, 30, (o, k) => ({ [DEAL.lead]: rec(`y${k}`) }));
  per(T.emailOverview, 60, (o, k) => ({ [EAO.period]: ['Last 10 days', 'Last 30 days', 'Last 60 days', 'Last 120 days', 'All time'][k % 5], [EAO.client]: [wsRec(o)], [EAO.sent]: 900 }));
  per(T.linkedinOverview, 30, (o, k) => ({ [LAO.period]: 'Last 30 days', [LAO.client]: [wsRec(o)] }));
  per(T.linkedinCampaigns, 40, (o, k) => ({ [LIC.name]: `LI ${k}`, [LIC.clientRecs]: wsRec(o) }));
  for (let i = 0; i < CLIENTS.length; i++) add(T.onboarding, i, { [ONB_CLIENT]: [wsRec(i)] });
  tables[T.onboarding].forEach((r, i) => { r.id = rec(`Onb${i}`); });
}

let nextSlot = 0, requests = 0;
async function request<X>(answer: () => X): Promise<X> {
  const now = Date.now(); const slot = Math.max(now, nextSlot); nextSlot = slot + GAP; requests++;
  await new Promise((r) => setTimeout(r, slot - now + LATENCY));
  return answer();
}
/** The rows a formula asks for: one client's when it names that client (EmailBison ID or a record name), else all. */
function narrow(rows: Row[], formula: string): Row[] {
  const owners = CLIENTS.map((name, i) => (formula.includes(`'${100 + i}'`) || formula.includes(`FIND('${100 + i}'`) || formula.includes(JSON.stringify(name)) || formula.includes(wsRec(i)) ? i : -1)).filter((i) => i >= 0);
  const id = /RECORD_ID\(\)='(rec\w+)'/.exec(formula)?.[1];
  if (id) return rows.filter((r) => r.id === id);
  return owners.length ? rows.filter((r) => owners.includes(r.owner)) : rows;
}
const at = {
  async list(table: string, formula: string, _fields: string[] = [], max = 100) {
    const rows = narrow(tables[table] ?? [], formula).slice(0, max);
    const out: AirtableRecord[] = [];
    for (let p = 0; p === 0 || p * PAGE < rows.length; p++) out.push(...(await request(() => rows.slice(p * PAGE, (p + 1) * PAGE).map((r) => ({ id: r.id, fields: { ...r.fields } })))));
    return out;
  },
  async get(table: string, id: string, fields: string[] = []) { return (await this.list(table, `RECORD_ID()='${id}'`, fields, 1))[0] ?? null; },
};

const user = { id: 1, email: 'pat@twentywest.com', name: 'Pat Doe', role: 'client' as const, clientRec: wsRec(0) };
const reset = () => { (portal as any)._resetPortalCache?.(); nextSlot = 0; };
async function time(sub: string): Promise<number> {
  const t = Date.now(); const r = await portal.portalRoute(at as any, user, sub);
  if (r.status !== 200) throw new Error(`${sub}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return Date.now() - t;
}
const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

seed();
const out: [string, string][] = [];
reset(); requests = 0;
{ const a = await time('/session'); const b = await time('/home'); out.push(['Home, cold (session, then home)', `${s(a + b)}  (${requests} Airtable requests)`]); }
reset(); requests = 0;
{ const a = await time('/session'); const b = await time('/onboarding'); out.push(['Onboarding, cold deep link (session, then onboarding)', `${s(a + b)}  (onboarding alone ${s(b)})`]); }
reset();
{ const a = await time('/onboarding'); out.push(['Onboarding, cold, nothing else asked', s(a)]); }
reset();
{ const a = await time('/documents'); out.push(['Documents, cold', s(a)]); }
reset();
{ const a = await time('/access'); out.push(['Access & logins, cold', s(a)]); }
// Cold, but the server has been up (it reads Workspace IDs when it starts; after this change only).
const upgraded = typeof (portal as any).cachedWs === 'function';
if (upgraded) {
  reset(); await (portal as any).cachedWs(at); nextSlot = 0;
  { const a = await time('/session'); const b = await time('/home'); out.push(['Home, cold, server up (session, then home)', s(a + b)]); }
  reset(); await (portal as any).cachedWs(at); nextSlot = 0;
  { const a = await time('/onboarding'); out.push(['Onboarding, cold, server up', s(a)]); }
}
// After 60 s idle (the cache's normal life): before this change every page read everything again.
reset(); await time('/session'); await time('/home');
if (upgraded) { (portal as any).portalSeen(user.clientRec); await (portal as any).warmPortalOnce(at); (portal as any).startPortalWarm(at, 180_000)(); }
// Warm: the client is using the portal (Home read just now; after this change the warmer has run once).
if (upgraded) { (portal as any).startPortalWarm(at, 180_000); }
for (const sub of ['/home', '/onboarding', '/documents', '/access', '/billing', '/notifications', '/campaigns', '/email', '/pipeline', '/our-meetings']) { const a = await time(sub); out.push([`${sub.slice(1)}, warm`, s(a)]); }
for (const [k, v] of out) console.log(`${k.padEnd(56)} ${v}`);
process.exit(0);
