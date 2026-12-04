// The client portal (HQ Step 4; v2 2026-11-26: every Softr page at portal.dulcy.io, see
// hq/portal-softr-inventory.md). A client login (role client) sees ONLY its own client's rows:
//   Home ("is this working?"), Email / LinkedIn / AI caller results, campaigns (review, calendar),
//   leads and pipeline (call feedback, close a deal), meetings, tasks, onboarding, documents,
//   access & credentials, billing, notifications.
// v3 (2026-11-26): the same reads regrouped into 3 tabs (Home · Leads · Account); Home and the
// Leads list are each one read (/portal/home, /portal/pipeline).
// Isolation:
//   - The client comes from the session (user.clientRec) only, never from the URL or the query.
//   - The server's route guard (server.ts clientMayCall) sends every other route a 403.
//   - Airtable reads name their fields (no fee, revenue, draft, note or password field), are
//     batched and cached 60 seconds for everyone, then cut to the session's client (slice). A row
//     that points at two clients is nobody's.
//   - Rows are given to the browser under an opaque key (a hash), never an Airtable record ID; a
//     key is only ever looked up among the session's own rows (findMine).
//   - Credentials (Workspace IDs → Logins) and onboarding answers are read on demand for the one
//     client, never cached and never logged.
//   - Every answer is built field by field (an allow-list), never by copying a record.
import { createHash } from 'node:crypto';
import type { AirtableRecord } from '../providers/airtable.js';
import { EMAILS, EF, RA, val } from '../agents/emailsFields.js';
import { clientFrom } from '../agents/atlas.js';
import { CC } from '../agents/scribe.js';
import { groupWorkspaces } from './clients.js';
import { CAMPAIGNS_T, KF } from './campaigns.js';
import { audienceRows, clientWhy, despin, industriesOf, LLF, subjectText } from './campaignAudience.js';
const LEAD_LISTS_T = 'tblVOg9BkPOMmnitt';
import { WORKSPACES, XF, oneLine } from './inbox.js';
import type { HqAirtable } from './decisions.js';
import type { HqUser } from './auth.js';
import { filterByPrefs, noteKeyOf, type NotifyPrefs } from './clientNotifyPrefs.js';
import { cachedRead, prime, resetSlot, warmSlot, type WarmSlot } from './warm.js';
import { buildTimeline } from './thread.js';
import { onboardingAnswers } from './onboardingQuestions.js';
import { leadExtras, type BisonLeadRead } from './portalLeadInfo.js';
import {
  CF, CFB, CX2, DEAL, DOC, EAO, EX, INV, LAO, LIC, MEET, NOTE, ONBOARDING_EDITABLE, ONB_CLIENT, PERIODS, PU, T, TASK, WS_LOGINS,
  CALL_STATUS, DEAL_TYPES, LEAD_STAGES, REVIEW_CHANGES, REVIEW_FEEDBACK, TARGETING_CHOICES,
} from './portalFields.js';

export const PORTAL_CACHE_MS = 60_000;
/** Leads and meetings go back this far. */
export const PORTAL_DAYS = 90;
/** Call feedback goes back this far (the pipeline itself is all time since 2026-11-30: long sales cycles). */
export const PIPELINE_DAYS = 365;
/** Bounce over 4% = we're fixing it; over 2.5% = we're watching it (RULES.md). Shown in words only. */
const LIMITS = { watch: 2.5, fix: 4 } as const;
const DAY = 86_400_000;
const INTERESTED = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
const POSITIVE_INTENT = ['Interested', 'Meeting Request', 'Info Request'];
const BOOKED_STAGES = ['Booked Meeting', 'Completed Meeting', 'Closed Deal'];
export const PIPELINE_STAGES = ['New Interested', 'In Conversation', 'Booked Meeting', 'Completed Meeting', 'Closed Deal', 'Closed -- Not Moving Forward', 'Lost'] as const;

/** Only these Workspace IDs fields are read (by name: grouping, the name, channels, AI caller totals, onboarding). No money field. */
const WS_FIELDS = ['Name', 'Status', 'Client Type', 'Client', 'ID', 'Cold Email', 'LinkedIn', 'AI Employee', 'Direct Mail', 'Calls Made', 'Answered Calls', 'Interested Calls', 'Onboarding_form_submitted', 'Onboarding',
  // The client's own people and domains (2026-11-30: never shown as leads; see ownPeople).
  'Billing Email', 'Booked Meeting Exclusion Domains',
  // 2026-12-01: whether the client has its shared Slack channel (notification settings offer Slack only then; never sent to the browser).
  'Slack Channel'];
/** Only these Campaigns fields are read. */
const C_FIELDS = [KF.name, KF.status, KF.stage, KF.client, KF.contacted, KF.sent, KF.replies, KF.interested, KF.booked, KF.bouncedPct, KF.startedAt, KF.completedAt, CX2.launch];
/** Only these Emails fields are read. No draft, policy, reasoning, history or note field. */
const E_FIELDS = [EF.leadName, EF.leadEmail, EF.company, EF.campaign, EF.latestReply, EF.latestReplyAt, EF.leadStatus, EF.stage, EF.workspace, EF.clientHandling, EF.dnc,
  RA.intent, RA.ownership, RA.clients, RA.wsRecord, XF.meetingBookedAt, XF.callBookedAt,
  // 2026-11-30 (Alex's review): the lead page shows phone and LinkedIn; our sending inbox tells the client's own domains.
  EF.phone, EX.linkedin, EX.inbox, 'fldv66oGZQQ9Qscmb' /* EmailBison lead id: one lead = one card */];

const n = (x: unknown): number => { const t = val(x); const v = Number(t); return t !== '' && Number.isFinite(v) ? v : 0; };
const txt = (x: unknown): string => (Array.isArray(x) ? x.map(txt).filter(Boolean).join(', ') : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? '') : String(x)).trim();
const REC = /^rec[A-Za-z0-9]{14}$/;
const recIds = (x: unknown): string[] => (Array.isArray(x) ? x : x ? [x] : []).map((y: any) => (typeof y === 'string' ? y : y?.id)).filter((y): y is string => typeof y === 'string' && REC.test(y));
/** The key a portal row is given in the browser. Deterministic, not reversible, and only ever matched against the session's own rows. */
export const opaque = (id: string) => createHash('sha256').update(`portal:${id}`).digest('base64url').slice(0, 12);
export const KEY_RE = /^[A-Za-z0-9_-]{12}$/;

/** Marked by `portal-leads-cleanup --apply` (a duplicate or another client's row): never read for the portal. */
export const PORTAL_HIDDEN = 'PORTAL-HIDDEN';
/** The EmailBison lead id on an Emails row. */
export const LEAD_ID = 'fldv66oGZQQ9Qscmb';
/** days 0 = all time (the pipeline, 2026-11-30: long sales cycles). */
export function emailsFormula(days = PIPELINE_DAYS): string {
  const after = (f: string) => `IS_AFTER({${f}},DATEADD(NOW(),-${days},'days'))`;
  return `AND(${days > 0 ? `OR(${after('Latest Reply Time')},${after('Meeting Booked At')},${after('Date of Call Booked')}),` : ''}`
    + `NOT(FIND('${PORTAL_HIDDEN}',{Duplicate Cleanup Archive}&'')),`
    + `OR(${INTERESTED.map((s) => `{Lead Status}='${s}'`).join(',')},{Pipeline Stage}!='',`
    + `{Meeting Booked At}!='',{Date of Call Booked}!='',{Client Handling},{Reply Ownership}='Handoff'))`;
}

export interface PortalSource {
  ws: AirtableRecord[]; campaigns: AirtableRecord[]; emails: AirtableRecord[]; readAt: string;
  /** Every campaign of every client (campaigns = the Active ones). */
  allCampaigns?: AirtableRecord[];
  tasks?: AirtableRecord[]; documents?: AirtableRecord[]; meetings?: AirtableRecord[]; invoices?: AirtableRecord[]; notifications?: AirtableRecord[];
  callFeedback?: AirtableRecord[]; deals?: AirtableRecord[]; emailOverview?: AirtableRecord[]; linkedinOverview?: AirtableRecord[]; linkedinCampaigns?: AirtableRecord[];
  /** Portal Users (name, email, client link; never the password): the client's own people, never shown as leads. */
  portalUsers?: AirtableRecord[];
}

/** One retry on a busy Airtable (HTTP 429 / 5xx). */
async function retry<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) { if ((e as Error)?.name !== 'RetryableError' && !/(?:Airtable|Database): (HTTP|network)/.test(String((e as Error)?.message))) throw e; await new Promise((r) => setTimeout(r, 1100)); return f(); }
}

// ---------- Reading (2026-11-30, Alex's walkthrough round 1: "Onboarding answers took 10+ s") ----------
// Before: every portal page waited for ONE read of 13 tables for EVERY client, in 5 waves one after another
// (~40 Airtable requests; the Emails pages come one after another), 10.5 s cold, and again every 60 s.
// Now (test/portalSpeed.bench.ts):
//   - Workspace IDs is read once for everyone (who owns what; slice() needs every client's records).
//   - Every other table is read PER CLIENT (a formula naming the client's EmailBison IDs or record names), each
//     table on its own, all at once, and cached per client and table. slice() still cuts the rows to the
//     session's client exactly as before: the formula only makes the read smaller, never wider.
//   - A page waits only for the tables it shows (PARTS_FOR): Onboarding = Workspace IDs + the one record.
//   - While a client uses the portal (last 30 minutes), its tables are read again in the background every few
//     minutes (startPortalWarm), and pages are served the warm copy (the warm.ts pattern, per client, bounded).
export type Part = 'campaigns' | 'emails' | 'tasks' | 'documents' | 'meetings' | 'invoices' | 'notifications' | 'callFeedback' | 'deals' | 'emailOverview' | 'linkedinOverview' | 'linkedinCampaigns' | 'portalUsers';
export const ALL_PARTS: readonly Part[] = ['campaigns', 'emails', 'tasks', 'documents', 'meetings', 'invoices', 'notifications', 'callFeedback', 'deals', 'emailOverview', 'linkedinOverview', 'linkedinCampaigns', 'portalUsers'];
/** How far back the per-client Emails read goes: all time (0; 2026-11-30, Alex: the pipeline shows every lead, long sales cycles). */
export const EMAILS_READ_DAYS = 0;

/** An Airtable string literal (double quotes). '' for a name we do not put in a formula (quotes, backslashes, line breaks). */
const lit = (x: string) => (/^[^"\\\n\r]{1,120}$/.test(x) ? JSON.stringify(x) : '');
/** What narrows a read to one client: its record IDs, names (as linked fields show them) and EmailBison IDs. Pure. */
export interface ClientKeys { recs: string[]; names: string[]; bison: string[] }
export function clientKeys(group: AirtableRecord[]): ClientKeys {
  const names = group.map((w) => val(w.fields.Name));
  return {
    recs: group.map((w) => w.id).filter((x) => REC.test(x)),
    // A name that cannot go in a formula: no narrowing by name at all (the read is everyone's; slice() cuts).
    names: names.every((x) => lit(x)) ? [...new Set(names)] : [],
    bison: [...new Set(group.map((w) => val(w.fields.ID)).filter((x) => /^\d{1,9}$/.test(x)))],
  };
}
/** A linked-record field that names one of the client's records (a link shows the linked record's Name). Pure. */
const linkNames = (field: string, k: ClientKeys) => (k.names.length ? `OR(${k.names.map((x) => `FIND(${lit(x)},ARRAYJOIN({${field}}))`).join(',')})` : '');
/** The base formula AND the client narrowing (none = the read is every client's; slice() still cuts). Pure. */
const and = (base: string, narrow: string) => (narrow ? `AND(${base},${narrow})` : base);
/** The per-client read of each table. Pure (exported for the tests). */
export function partQuery(part: Part, k: ClientKeys): { table: string; formula: string; fields: string[]; max: number } {
  switch (part) {
    case 'campaigns': return { table: CAMPAIGNS_T, formula: and(`AND({Client}!='',OR({Campaign Status}!='',{Workflow Stage}!=''))`, linkNames('Client', k)), fields: C_FIELDS, max: 3000 };
    case 'emails': {
      // Every way an Emails row names its client (slice() checks the same): EmailBison ID, the Reply Agent record ID, the Clients Table link.
      const ors = k.names.length ? [...k.bison.map((b) => `{Workspace ID (Bison)}='${b}'`), ...k.recs.map((r) => `{Dulcy Reply Agent Workspace Record ID}='${r}'`), ...k.names.map((x) => `FIND(${lit(x)},ARRAYJOIN({Clients Table}))`)] : [];
      return { table: EMAILS, formula: and(emailsFormula(EMAILS_READ_DAYS), ors.length ? `OR(${ors.join(',')})` : ''), fields: E_FIELDS, max: 10000 };
    }
    case 'tasks': return { table: T.tasks, formula: and(`{Client}!=''`, linkNames('Client', k)), fields: Object.values(TASK), max: 3000 };
    case 'documents': return { table: T.documents, formula: and(`AND({Workspace IDs}!='',NOT({Internal?}))`, linkNames('Workspace IDs', k)), fields: Object.values(DOC), max: 3000 };
    case 'meetings': return { table: T.meetings, formula: and(`AND({Workspace IDs}!='',NOT({Hide}))`, linkNames('Workspace IDs', k)), fields: Object.values(MEET), max: 3000 };
    case 'invoices': return { table: T.invoices, formula: and(`AND({Client}!='',NOT({Hide}))`, linkNames('Client', k)), fields: Object.values(INV), max: 3000 };
    case 'notifications': return { table: T.notifications, formula: and(`AND({Client}!='',NOT({Dismissed}))`, linkNames('Client', k)), fields: Object.values(NOTE), max: 3000 };
    // Deals hang off Emails rows (no client field to narrow by): read for everyone, slice() keeps the client's.
    // Call feedback: by the EmailBison ID its Emails row carries (a row without one is read too; slice() keeps the client's).
    case 'callFeedback': return { table: T.callFeedback, formula: and(`IS_AFTER({Created},DATEADD(NOW(),-${PIPELINE_DAYS},'days'))`, k.bison.length && k.names.length ? `OR(ARRAYJOIN({Workspace ID Formula (from Emails)})='',${k.bison.map((b) => `FIND('${b}',ARRAYJOIN({Workspace ID Formula (from Emails)}))`).join(',')})` : ''), fields: Object.values(CF), max: 5000 };
    case 'deals': return { table: T.closedDeals, formula: `{lead}!=''`, fields: Object.values(DEAL), max: 3000 };
    case 'emailOverview': return { table: T.emailOverview, formula: and(`{Client}!=''`, linkNames('Client', k)), fields: Object.values(EAO), max: 3000 };
    case 'linkedinOverview': return { table: T.linkedinOverview, formula: and(`{Client}!=''`, linkNames('Client', k)), fields: Object.values(LAO), max: 3000 };
    case 'portalUsers': return { table: T.portalUsers, formula: and(`{Email}!=''`, linkNames('Client Associated', k)), fields: [PU.name, PU.email, PU.client], max: 2000 };
    case 'linkedinCampaigns': return { table: T.linkedinCampaigns, formula: and(`{Campaign Name}!=''`, k.recs.length ? `OR(${k.recs.map((r) => `FIND('${r}',ARRAYJOIN({Record ID (from Client) (from Email Campaigns)}))`).join(',')})` : ''), fields: Object.values(LIC), max: 3000 };
  }
}
/** The tables each page shows (a page waits for these only). */
const HOME_PARTS: Part[] = ['campaigns', 'emails', 'portalUsers', 'callFeedback', 'tasks', 'notifications', 'emailOverview', 'linkedinOverview', 'linkedinCampaigns', 'meetings'];
// Every page that shows Emails rows also reads Portal Users (the client's own people are never shown as leads).
export const PARTS_FOR: Record<string, readonly Part[]> = {
  session: HOME_PARTS.filter((p) => p !== 'meetings'), home: HOME_PARTS,
  email: ['campaigns', 'emailOverview'], linkedin: ['linkedinOverview', 'linkedinCampaigns'], 'ai-caller': [],
  campaigns: ['campaigns'], campaign: ['campaigns'], calendar: ['campaigns'], pathway: ['campaigns', 'emails', 'portalUsers'],
  // Round 2: the Leads totals strip also reads the invoices (investment per meeting).
  pipeline: ['emails', 'portalUsers', 'callFeedback', 'deals', 'invoices', 'emailOverview', 'campaigns'], invoice: ['invoices'], lead: ['emails', 'portalUsers', 'callFeedback', 'deals'], feedback: ['emails', 'portalUsers', 'callFeedback'],
  tasks: ['tasks'], documents: ['documents'], 'our-meetings': ['meetings'], billing: ['invoices'],
  // 2026-12-01: each notification opens its lead or campaign (View), so the list also reads those.
  notifications: ['notifications', 'emails', 'portalUsers', 'campaigns'],
  access: [], onboarding: [], period: ['emails', 'portalUsers', 'emailOverview', 'linkedinOverview', 'linkedinCampaigns', 'campaigns'],
};

let portalWarmMs = 0;
/** How long a copy is served: 60 seconds, or one warm round + 2 minutes while the portal warmer runs. */
const ttl = () => Math.max(PORTAL_CACHE_MS, portalWarmMs);
const wsCache: WarmSlot<AirtableRecord[]> = warmSlot();
/** Per client (its main record): one slot per table and the onboarding record. Bounded: the least recently used goes. */
interface ClientCache { parts: Map<Part, WarmSlot<AirtableRecord[]>>; onboarding: WarmSlot<AirtableRecord | null>; used: number; seen: number }
export const MAX_CLIENT_CACHES = 40;
const clients = new Map<string, ClientCache>();
function clientCache(main: string, now = Date.now()): ClientCache {
  let c = clients.get(main);
  if (!c) {
    if (clients.size >= MAX_CLIENT_CACHES) { const oldest = [...clients].sort((a, b) => a[1].used - b[1].used)[0]; if (oldest) clients.delete(oldest[0]); }
    c = { parts: new Map(), onboarding: warmSlot(), used: now, seen: 0 };
    clients.set(main, c);
  }
  c.used = now;
  return c;
}
const slotOf = (c: ClientCache, p: Part) => { let w = c.parts.get(p); if (!w) { w = warmSlot(); c.parts.set(p, w); } return w; };

let wsReadAt = 0;
const readWs = (at: Pick<HqAirtable, 'list'>) => retry(() => at.list(WORKSPACES, `{Name}!=''`, WS_FIELDS, 300, { byName: true })).then((r) => { wsReadAt = Date.now(); return r; });
/** Pages may use a Workspace IDs copy up to this old while a fresh one is read in the background (who owns what rarely changes). */
export const WS_STALE_MS = 10 * 60_000;
/** Workspace IDs for a portal page: the last copy at once when it is under WS_STALE_MS old (a fresh read starts if due), else the read. */
function wsForPage(at: Pick<HqAirtable, 'list'>, now: number): Promise<AirtableRecord[]> {
  const fresh = cachedWs(at, now);
  if (wsCache.last && now - wsReadAt < WS_STALE_MS) { fresh.catch(() => undefined); return Promise.resolve(wsCache.last); }
  return fresh;
}
/** Workspace IDs for everyone (who owns what). */
export function cachedWs(at: Pick<HqAirtable, 'list'>, now = Date.now()): Promise<AirtableRecord[]> {
  return cachedRead(wsCache, () => readWs(at), ttl(), PORTAL_CACHE_MS, false, now);
}
async function readPart(at: Pick<HqAirtable, 'list'>, part: Part, k: ClientKeys): Promise<AirtableRecord[]> {
  const q = partQuery(part, k);
  const rows = await retry(() => at.list(q.table, q.formula, q.fields, q.max));
  // The formulas already filter; filtered again so a wider copy of the rows can never widen an answer.
  if (part === 'documents') return rows.filter((d) => d.fields[DOC.internal] !== true);
  if (part === 'meetings') return rows.filter((m) => m.fields[MEET.hide] !== true);
  if (part === 'invoices') return rows.filter((i) => i.fields[INV.hide] !== true);
  if (part === 'notifications') return rows.filter((x) => x.fields[NOTE.dismissed] !== true);
  return rows;
}

/**
 * The source for ONE client with only the tables asked for (the others empty: the page does not show them).
 * null = the login's record is not a client any more.
 */
export async function clientSource(at: Pick<HqAirtable, 'list'>, clientRec: string, parts: readonly Part[] = ALL_PARTS, now = Date.now()): Promise<PortalSource | null> {
  const ws = await wsForPage(at, now);
  const g = groupOf(ws, clientRec);
  if (!g) return null;
  const k = clientKeys(g); const c = clientCache(g[0].id, now);
  const got = await Promise.all(parts.map((p) => cachedRead(slotOf(c, p), () => readPart(at, p, k), ttl(), PORTAL_CACHE_MS, false, now)));
  const pick = (p: Part) => (parts.includes(p) ? got[parts.indexOf(p)] : []);
  const allCampaigns = pick('campaigns');
  return {
    ws, allCampaigns, campaigns: allCampaigns.filter((x) => val(x.fields[KF.status]) === 'Active'), emails: pick('emails'),
    tasks: pick('tasks'), documents: pick('documents'), meetings: pick('meetings'), invoices: pick('invoices'), notifications: pick('notifications'),
    callFeedback: pick('callFeedback'), deals: pick('deals'), emailOverview: pick('emailOverview'), linkedinOverview: pick('linkedinOverview'), linkedinCampaigns: pick('linkedinCampaigns'),
    portalUsers: pick('portalUsers'), readAt: new Date(now).toISOString(),
  };
}

export function _resetPortalCache() { resetSlot(wsCache); wsCache.last = undefined; wsReadAt = 0; clients.clear(); portalWarmMs = 0; }
/** After a client's own write (or a campaign change): the next read is fresh. */
export const invalidatePortalCache = () => { resetSlot(wsCache); for (const c of clients.values()) { for (const w of c.parts.values()) resetSlot(w); resetSlot(c.onboarding); } };
/** Every client's Workspace IDs rows (Users page, auto-link, notification settings). */
export async function cachedPortalSource(at: Pick<HqAirtable, 'list'>): Promise<Pick<PortalSource, 'ws'>> { return { ws: await cachedWs(at) }; }

/** A portal request from this client (server.ts): the warmer keeps its tables warm for 30 minutes after. */
export const PORTAL_IDLE_MS = 30 * 60_000;
export function portalSeen(clientRec: string, now = Date.now()): void {
  const g = wsCache.last ? groupOf(wsCache.last, clientRec) : null;
  if (g) clientCache(g[0].id, now).seen = now;
}
/**
 * One background round: each client seen in the last 30 minutes (newest first, at most `max`) has every table
 * read again; clients one after another, so the Airtable calls stay bounded. Returns how many clients.
 */
export async function warmPortalOnce(at: Pick<HqAirtable, 'list' | 'get'>, now = Date.now(), max = 8): Promise<number> {
  const active = [...clients].filter(([, c]) => c.seen && now - c.seen <= PORTAL_IDLE_MS).sort((a, b) => b[1].seen - a[1].seen).slice(0, max);
  if (!active.length) return 0;
  await prime(wsCache, () => readWs(at));
  const ws = wsCache.last ?? [];
  let n = 0;
  for (const [main, c] of active) {
    const g = groupOf(ws, main);
    if (!g) continue;
    const k = clientKeys(g);
    await Promise.all(ALL_PARTS.map((p) => prime(slotOf(c, p), () => readPart(at, p, k))));
    await prime(c.onboarding, () => readOnboarding(at, g));
    n++;
  }
  return n;
}
/** Start the portal warmer (everyMs > 0). Returns the stop. */
export function startPortalWarm(at: Pick<HqAirtable, 'list' | 'get'>, everyMs: number): () => void {
  if (!(everyMs > 0)) return () => undefined;
  portalWarmMs = everyMs + 2 * 60_000;
  // Who owns what, read once at start: the first client after a restart waits only for its own tables.
  void prime(wsCache, () => readWs(at));
  let running = false;
  const t = setInterval(() => { if (running) return; running = true; void warmPortalOnce(at).catch(() => 0).finally(() => { running = false; }); }, everyMs);
  t.unref?.();
  return () => { clearInterval(t); portalWarmMs = 0; };
}

/** Who owns what: each Workspace IDs record, EmailBison workspace ID and workspace name → its client group. */
export interface Owners { groups: AirtableRecord[][]; byRec: Map<string, number>; byBison: Map<string, number>; byName: Map<string, number> }
export function owners(ws: AirtableRecord[]): Owners {
  const groups = groupWorkspaces(ws);
  const byRec = new Map<string, number>(); const byBison = new Map<string, number>(); const byName = new Map<string, number>();
  const twice = new Set<string>();
  groups.forEach((g, i) => g.forEach((w) => {
    byRec.set(w.id, i); const b = val(w.fields.ID); if (b) byBison.set(b, i);
    const nm = val(w.fields.Name).toLowerCase();
    if (nm) { if (byName.has(nm) && byName.get(nm) !== i) twice.add(nm); else byName.set(nm, i); }
  }));
  for (const nm of twice) byName.delete(nm); // a name two clients share tells nothing
  return { groups, byRec, byBison, byName };
}
/** The workspace a campaign name starts with ("[Twenty West Media (Internal)] …" → that name), '' when none. Pure. */
export const campaignOwnerName = (campaign: string) => (/^\s*\[([^\]]{1,120})\]/.exec(campaign)?.[1] ?? '').trim();
/**
 * Every client an Emails row points at, by the row's own fields: each Clients Table link, the Reply Agent workspace
 * record, the EmailBison workspace ID, and the workspace its campaign name starts with ("[Name] …", when that name
 * is a known workspace). -1 = a record / ID that is not in Workspace IDs. Pure.
 *
 * 2026-11-30 leak (Alex, View as Human Marketing): Joseph LaPointe's row rec83By7Z5F8fFB2f had Workspace ID 72, Clients
 * Table and Reply Agent record all = Human Marketing, but campaign "[Twenty West Media (Internal)] …" (a copy of
 * Twenty West's row recZgJjwRtGDhqyML, same reply id 1872968). The engine's reply reconcile wrote it while the shared
 * EmailBison key was switched to workspace 66 under its read of 72. Every client link on the row was wrong, so only
 * the campaign could tell; slice() now counts the campaign too, and a row naming two clients is nobody's.
 */
export function emailOwnerMarks(f: Record<string, unknown>, o: Pick<Owners, 'byRec' | 'byBison' | 'byName'>): number[] {
  const marks: number[] = [];
  for (const id of recIds(f[RA.clients])) marks.push(o.byRec.get(id) ?? -1);
  const ra = val(f[RA.wsRecord]); if (ra) marks.push(REC.test(ra) ? o.byRec.get(ra) ?? -1 : -1);
  const bison = val(f[EF.workspace]); if (bison) marks.push(o.byBison.get(bison) ?? -1);
  const camp = campaignOwnerName(val(f[EF.campaign])).toLowerCase();
  if (camp && o.byName.has(camp)) marks.push(o.byName.get(camp)!);
  return marks;
}
/**
 * The one client an Emails row really belongs to, or null (2026-12-01): its EmailBison workspace ID decides when the
 * campaign name and the Reply Agent record agree with it or are empty. Many September rows have Workspace ID 66 / 72
 * (sent from Twenty West / Human inboxes) but a stale Clients Table link to Dulcy: they are Twenty West's / Human's.
 * The leak row (ID 72, campaign "[Twenty West …]") disagrees, so it is nobody's. Without an ID: every mark must agree. Pure.
 */
export function trueOwner(f: Record<string, unknown>, o: Pick<Owners, 'byRec' | 'byBison' | 'byName'>): number | null {
  const bisonId = val(f[EF.workspace]);
  const bison = bisonId ? o.byBison.get(bisonId) : undefined;
  const campName = campaignOwnerName(val(f[EF.campaign])).toLowerCase();
  const camp = campName && o.byName.has(campName) ? o.byName.get(campName)! : undefined;
  const raRec = val(f[RA.wsRecord]); const ra = raRec && REC.test(raRec) ? o.byRec.get(raRec) ?? -1 : undefined;
  // A row linked to two different clients in the Clients Table stays nobody's (the strict rule); one stale link is fixable.
  const linked = new Set(recIds(f[RA.clients]).map((id) => o.byRec.get(id) ?? -1));
  if (linked.size > 1) return null;
  if (bison !== undefined && (camp === undefined || camp === bison) && (ra === undefined || ra === bison)) return bison;
  const m = emailOwnerMarks(f, o);
  return m.length > 0 && m.every((x) => x === m[0] && x >= 0) ? m[0] : null;
}
/** Rows dropped by the ownership guard, logged once each (no names or emails in the log). */
const guardLogged = new Set<string>();
function logDropped(table: string, id: string, client: string, why: string) {
  const k = `${table}:${id}:${client}`;
  if (guardLogged.has(k)) return;
  if (guardLogged.size > 5000) guardLogged.clear();
  guardLogged.add(k);
  console.error(JSON.stringify({ level: 'warn', message: 'portal: row dropped by the client guard', table, record: id, client, why }));
}

const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|mail|yandex)\.[a-z.]+$/;
const domainOf = (email: string) => { const m = /@([a-z0-9.-]+\.[a-z]{2,})$/i.exec(email.trim()); return m ? m[1].toLowerCase().replace(/^www\./, '') : ''; };
const nameParts = (name: string) => name.toLowerCase().replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter((x) => x.length > 0);
export interface OwnPeople { emails: Set<string>; domains: Set<string>; names: { first: string; last: string }[]; /** our sending inboxes (not own people; see leadRows) */ inboxes?: Set<string> }
/**
 * The client's own people (2026-11-30, Alex: "Zach Keahey shows as a lead even though he is the client's own contact"):
 * Portal Users (name, email), Workspace IDs Billing Email and Booked Meeting Exclusion Domains, and the client's sending
 * inboxes (Inbox Email on its rows: the domain, and "first.last@" as a sender name). Free-mail domains never count. Pure.
 */
export function ownPeople(group: AirtableRecord[], portalUsers: AirtableRecord[], emails: AirtableRecord[]): OwnPeople {
  const out: OwnPeople = { emails: new Set(), domains: new Set(), names: [], inboxes: new Set() };
  const addEmail = (e: string) => { const x = e.trim().toLowerCase(); if (!/^[^@\s]+@[^@\s]+$/.test(x)) return; out.emails.add(x); const d = domainOf(x); if (d && !FREE_MAIL.test(d)) out.domains.add(d); };
  const addName = (n: string) => { const p = nameParts(n); if (p.length >= 2) out.names.push({ first: p[0], last: p[p.length - 1] }); };
  for (const u of portalUsers) { addEmail(val(u.fields[PU.email])); addName(val(u.fields[PU.name])); }
  for (const w of group) {
    addEmail(val(w.fields['Billing Email']));
    // NOT 'Booked Meeting Exclusion Domains': those are PROSPECTS who already booked (kept out of new campaigns), the
    // best leads, never the client's own people (2026-11-30 fix: they hid HeyBode, a WON deal).
  }
  for (const e of emails) {
    const inbox = val(e.fields[EX.inbox]).toLowerCase();
    // The sending inboxes are NOT "own people" for the lead-email check: many rows hold our inbox in Leads Email (the last
    // message was ours), and those are real leads (2026-11-30 fix). Only the sender NAME is the client's person.
    if (inbox) out.inboxes!.add(inbox);
    const local = /^([a-z]+)[._]([a-z]+)@/.exec(inbox); if (local) out.names.push({ first: local[1], last: local[2] });
  }
  return out;
}
/** The email is one of the client's own people (or on one of its domains). Pure. */
export const isOwnEmail = (email: string, p: OwnPeople) => { const x = email.trim().toLowerCase(); const d = domainOf(x); return !!x && (p.emails.has(x) || (!!d && p.domains.has(d))); };
/** The name is one of the client's own people: same last name and first initial ("Zack Keahey" = "Zachary Keahey"). Pure. */
export const isOwnName = (name: string, p: OwnPeople) => { const n = nameParts(name); if (n.length < 2) return false; const first = n[0], last = n[n.length - 1]; return p.names.some((x) => x.last === last && x.first[0] === first[0]); };
/**
 * The rows a client sees as leads: not one of its own people. A row whose EMAIL is the client's own (or on its domain)
 * is left out. A row whose NAME is the client's (their person answered in the thread, e.g. "Zack Keahey" on
 * steve@kiddangerous.com, a real booked lead) is kept, shown under the company or the email instead. Pure.
 */
export function leadRows(rows: AirtableRecord[], p: OwnPeople): AirtableRecord[] {
  const out: AirtableRecord[] = [];
  for (const e of rows) {
    if (isOwnEmail(val(e.fields[EF.leadEmail]), p)) continue;
    // Lead email = our own sending inbox (the last message was ours): a real lead when it has a name or company; with
    // neither there is nothing to show (2026-11-30).
    if (p.inboxes?.has(val(e.fields[EF.leadEmail]).trim().toLowerCase()) && !val(e.fields[EF.leadName]).trim() && !val(e.fields[EF.company]).trim()) continue;
    if (isOwnName(val(e.fields[EF.leadName]), p)) out.push({ ...e, fields: { ...e.fields, [EF.leadName]: val(e.fields[EF.company]) || val(e.fields[EF.leadEmail]) || 'Unknown name' } });
    else out.push(e);
  }
  return out;
}

/** The client's group from any of its records (null = not a client any more). Pure. */
export function groupOf(ws: AirtableRecord[], clientRec: string): AirtableRecord[] | null {
  return groupWorkspaces(ws).find((g) => g.some((w) => w.id === clientRec)) ?? null;
}
/** The client's name: the shortest name in the group without "(Internal)" (as clients.ts). Pure. */
export function groupName(g: AirtableRecord[]): string {
  const names = g.map((w) => val(w.fields.Name).replace(/\s*\(internal\)\s*$/i, '').trim()).filter(Boolean);
  return names.reduce((a, b) => (b.length < a.length ? b : a), names[0] ?? 'Your company');
}

/** Resolve the client a new client login is for (Users page): the group's main record and name. */
export async function resolvePortalClient(at: Pick<HqAirtable, 'list'>, rec: string): Promise<{ id: string; name: string } | null> {
  const g = groupOf((await cachedPortalSource(at)).ws, rec);
  return g ? { id: g[0].id, name: groupName(g) } : null;
}

export interface Mine {
  group: AirtableRecord[]; campaigns: AirtableRecord[]; allCampaigns: AirtableRecord[]; emails: AirtableRecord[];
  tasks: AirtableRecord[]; documents: AirtableRecord[]; meetings: AirtableRecord[]; invoices: AirtableRecord[]; notifications: AirtableRecord[];
  callFeedback: AirtableRecord[]; deals: AirtableRecord[]; emailOverview: AirtableRecord[]; linkedinOverview: AirtableRecord[]; linkedinCampaigns: AirtableRecord[];
  /** The client's own people (never shown as leads). */
  own: OwnPeople;
}

/**
 * The part of the source that belongs to ONE client. A row counts only when every client it points
 * at is this one (an Emails row linked to client A with client B's EmailBison ID is nobody's). Pure.
 */
export function slice(src: PortalSource, clientRec: string): Mine | null {
  const o = owners(src.ws);
  const me = o.groups.findIndex((g) => g.some((w) => w.id === clientRec));
  if (me < 0) return null;
  const group = o.groups[me];
  const mineOnly = (marks: (number | undefined)[]) => { const set = new Set(marks.filter((x) => x !== undefined)); return set.size === 1 && set.has(me); };
  // The hard guard (2026-11-30): every row a client gets belongs to this client by its own link(s); anything else is
  // dropped and logged (the per-client reads already narrow; this is what makes a wrong row impossible to show).
  const clientId = group[0].id;
  const guard = (table: string, ok: (r: AirtableRecord) => boolean) => (r: AirtableRecord) => { if (ok(r)) return true; logDropped(table, r.id, clientId, 'not this client\'s by its own link'); return false; };
  const byLink = (field: string) => (r: AirtableRecord) => { const ids = recIds(r.fields[field]); return ids.length > 0 && mineOnly(ids.map((id) => o.byRec.get(id) ?? -1)); };
  // Inactive campaigns are never shown to a client (Alex 2026-11-30).
  const allCampaigns = (src.allCampaigns ?? src.campaigns).filter(byLink(KF.client)).filter((c) => !hiddenCampaign(c.fields));
  const owned = src.emails.filter(guard(EMAILS, (e) => trueOwner(e.fields, o) === me));
  const portalUsers = (src.portalUsers ?? []).filter(byLink(PU.client));
  const own = ownPeople(group, portalUsers, owned);
  // The client's own people are never leads (feedback and deals still match the rows they hang off).
  const emails = leadRows(owned, own);
  // Feedback and deals hang off an Emails row: kept only when every lead they name is one of this client's rows.
  const myEmails = new Set(owned.map((e) => e.id));
  const byLead = (leadField: string, linkField: string) => (r: AirtableRecord) => {
    const ids = [...recIds(val(r.fields[leadField])), ...recIds(r.fields[linkField])];
    return ids.length > 0 && ids.every((id) => myEmails.has(id));
  };
  return {
    group, allCampaigns, campaigns: allCampaigns.filter((c) => val(c.fields[KF.status]) === 'Active'), emails,
    tasks: (src.tasks ?? []).filter(guard(T.tasks, byLink(TASK.client))),
    documents: (src.documents ?? []).filter((d) => d.fields[DOC.internal] !== true).filter(guard(T.documents, byLink(DOC.client))),
    meetings: (src.meetings ?? []).filter((m) => m.fields[MEET.hide] !== true).filter(guard(T.meetings, byLink(MEET.client))),
    invoices: (src.invoices ?? []).filter((i) => i.fields[INV.hide] !== true).filter(guard(T.invoices, byLink(INV.client))),
    notifications: (src.notifications ?? []).filter((x) => x.fields[NOTE.dismissed] !== true).filter(guard(T.notifications, byLink(NOTE.client))),
    callFeedback: (src.callFeedback ?? []).filter(byLead(CF.lead, CF.emails)),
    deals: (src.deals ?? []).filter(byLead(DEAL.lead, DEAL.emails)),
    emailOverview: (src.emailOverview ?? []).filter(byLink(EAO.client)),
    linkedinOverview: (src.linkedinOverview ?? []).filter(byLink(LAO.client)),
    linkedinCampaigns: (src.linkedinCampaigns ?? []).filter((r) => { const ids = recIds(txt(r.fields[LIC.clientRecs]).split(/\s*,\s*/)); return ids.length > 0 && mineOnly(ids.map((id) => o.byRec.get(id) ?? -1)); }),
    own,
  };
}

/** A row of this client's, by the key the browser holds (null when it is not this client's). Pure. */
export function findMine(rows: AirtableRecord[], key: string): AirtableRecord | null {
  if (!KEY_RE.test(key)) return null;
  return rows.find((r) => opaque(r.id) === key) ?? null;
}

const bookedAt = (f: Record<string, unknown>) => val(f[XF.meetingBookedAt]) || val(f[XF.callBookedAt]);
/**
 * The call has happened, so feedback is due: "Date of Call Booked" is the call's day (Airtable's Call
 * Feedback Sync writes a new date there), so the day after it; with only "Meeting Booked At" (the day
 * it was booked, not held: UNKNOWN when the call is), two days after booking.
 */
/** Today in New York (Dulcy's day): the UTC day turned over at 7-8 pm ET. */
const etDay = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export const callHappened = (f: Record<string, unknown>, now: number) => {
  const callDay = val(f[XF.callBookedAt]).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(callDay)) return callDay < etDay(now);
  const t = Date.parse(val(f[XF.meetingBookedAt]));
  return Number.isFinite(t) && t <= now - 2 * DAY;
};
const isBooked = (f: Record<string, unknown>) => BOOKED_STAGES.includes(val(f[EF.stage])) || !!bookedAt(f);
const isHanded = (f: Record<string, unknown>) => f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff';
const isPositive = (f: Record<string, unknown>) => INTERESTED.includes(val(f[EF.leadStatus])) || POSITIVE_INTENT.includes(val(f[RA.intent]));
const within = (iso: string, now: number, days: number) => { const t = Date.parse(iso); return Number.isFinite(t) && t >= now - days * DAY && t <= now + DAY; };
const recent = (iso: string, now: number) => within(iso, now, PORTAL_DAYS);
/** Shown to the client: booked, or a yes handed to them, or on the pipeline. Never a reply Echo is still working on. */
export const visibleLead = (f: Record<string, unknown>) => f[EF.dnc] !== true && (isBooked(f) || (isHanded(f) && isPositive(f)) || (PIPELINE_STAGES as readonly string[]).includes(val(f[EF.stage])));

export type Deliverability = 'healthy' | 'watching' | 'fixing';
const deliverabilityOf = (bounce: number): Deliverability => (bounce > LIMITS.fix ? 'fixing' : bounce > LIMITS.watch ? 'watching' : 'healthy');
const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
/** Bounce health in words. Pure. */
export function healthText(states: Deliverability[]): { status: Deliverability; text: string } {
  const fixing = states.filter((x) => x === 'fixing').length, watching = states.filter((x) => x === 'watching').length;
  if (fixing) return { status: 'fixing', text: `We're fixing deliverability on ${plural(fixing, 'campaign', 'campaigns')}.` };
  if (watching) return { status: 'watching', text: `Healthy. We're keeping a close eye on ${plural(watching, 'campaign', 'campaigns')}.` };
  return { status: 'healthy', text: 'Healthy. Your emails are reaching inboxes.' };
}

export interface PortalCampaign { name: string; sent: number; replies: number; interested: number; booked: number; deliverability: Deliverability }
export interface PortalOverview {
  client: { name: string };
  results: { interested7: number; interested30: number; booked7: number; booked30: number };
  campaigns: PortalCampaign[]; health: { status: Deliverability; text: string }; readAt: string;
}
export interface PortalLead { key: string; name: string; company: string; email: string; message: string; date: string; status: 'booked' | 'sent'; bookedOn: string }
export interface PortalMeeting { key: string; name: string; company: string; bookedOn: string }

function counts(mine: Mine, now: Date) {
  // The same counting as Atlas and the HQ Clients screen (clientFrom), on this client's rows only.
  const byName = mine.emails.map((e) => ({ ...e, fields: {
    'Workspace ID (Bison)': e.fields[EF.workspace], 'Lead Status': e.fields[EF.leadStatus], 'Latest Reply Time': e.fields[EF.latestReplyAt],
    'Meeting Booked At': e.fields[XF.meetingBookedAt], 'Date of Call Booked': e.fields[XF.callBookedAt],
  } }));
  return clientFrom(mine.group, { emails: byName, campaigns: [] }, now);
}
const liveCampaigns = (mine: Mine): PortalCampaign[] => mine.campaigns.map((x) => ({
  name: val(x.fields[KF.name]) || 'Campaign', sent: n(x.fields[KF.sent]), replies: n(x.fields[KF.replies]), interested: n(x.fields[KF.interested]), booked: n(x.fields[KF.booked]),
  deliverability: deliverabilityOf(n(x.fields[KF.bouncedPct])),
})).sort((a, b) => b.sent - a.sent || a.name.localeCompare(b.name));

/** Overview for one client. Pure (now passed in). */
export function buildOverview(src: PortalSource, clientRec: string, now = new Date()): PortalOverview | null {
  const mine = slice(src, clientRec);
  if (!mine) return null;
  const c = counts(mine, now);
  const campaigns = liveCampaigns(mine);
  return {
    client: { name: groupName(mine.group) },
    results: { interested7: c.interested7, interested30: c.interested30, booked7: c.booked7, booked30: c.booked30 },
    campaigns, health: healthText(campaigns.map((x) => x.deliverability)), readAt: src.readAt,
  };
}

/** Leads: positive replies handed to the client, or booked, in the last 90 days; newest first. Pure. */
export function buildLeads(src: PortalSource, clientRec: string, now = Date.now()): PortalLead[] | null {
  const mine = slice(src, clientRec);
  if (!mine) return null;
  return mine.emails.filter((e) => e.fields[EF.dnc] !== true && (isBooked(e.fields) || (isHanded(e.fields) && isPositive(e.fields))))
    .map((e): PortalLead => {
      const f = e.fields; const booked = isBooked(f);
      return {
        key: opaque(e.id), name: val(f[EF.leadName]) || 'Unknown name', company: val(f[EF.company]), email: val(f[EF.leadEmail]),
        message: oneLine(val(f[EF.latestReply]), 1200), date: val(f[EF.latestReplyAt]), status: booked ? 'booked' : 'sent', bookedOn: booked ? bookedAt(f) : '',
      };
    })
    .filter((l) => recent(l.bookedOn || l.date, now))
    .sort((a, b) => (b.bookedOn || b.date).localeCompare(a.bookedOn || a.date));
}

/** Meetings: booked in the last 90 days, newest first. Pure. */
export function buildMeetings(src: PortalSource, clientRec: string, now = Date.now()): PortalMeeting[] | null {
  const mine = slice(src, clientRec);
  if (!mine) return null;
  return mine.emails.filter((e) => e.fields[EF.dnc] !== true && bookedAt(e.fields) && recent(bookedAt(e.fields), now))
    .map((e) => ({ key: opaque(e.id), name: val(e.fields[EF.leadName]) || 'Unknown name', company: val(e.fields[EF.company]), bookedOn: bookedAt(e.fields) }))
    .sort((a, b) => b.bookedOn.localeCompare(a.bookedOn));
}

// ---------- v2 screens (pure builders on one client's slice) ----------
const files = (x: unknown) => (Array.isArray(x) ? x : []).map((a: any) => ({ name: String(a?.filename ?? 'File'), href: String(a?.url ?? '') })).filter((a) => /^https:\/\//.test(a.href));
const isoDay = (s: string) => (/^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '');
const monthStart = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
const inMonth = (iso: string, now: Date) => { const t = Date.parse(iso); return Number.isFinite(t) && t >= monthStart(now) && t <= now.getTime() + DAY; };

export type CampaignState = 'review' | 'changes' | 'building' | 'live' | 'paused' | 'finished';
export const CAMPAIGN_STATE_LABEL: Record<CampaignState, string> = {
  review: 'Waiting for your approval', changes: 'Updating with your feedback', building: 'Being prepared', live: 'Live', paused: 'Paused', finished: 'Completed',
};
/**
 * What the client sees for a campaign (Alex's walkthrough 2026-11-30), from the two fields the portal reads:
 *   Campaign Status Active                                  -> Live
 *   Campaign Status Completed                               -> Completed
 *   Campaign Status Paused                                  -> Paused
 *   Campaign Status Inactive                                -> never shown (hidden(); slice() drops it)
 *   Workflow Stage Client Review (any other status)         -> Waiting for your approval
 *   Workflow Stage Changes Requested                        -> Updating with your feedback
 *   anything else (Draft, Emails Generated, Spintax Generated, Uploaded, Waiting for Approval = our internal
 *   approval, or no status with a Workflow Stage)          -> Being prepared
 * Pure.
 */
export function campaignState(f: Record<string, unknown>): CampaignState {
  const st = val(f[KF.status]); const wf = val(f[KF.stage]);
  if (st === 'Active') return 'live';
  if (st === 'Completed') return 'finished';
  if (st === 'Paused') return 'paused';
  if (wf === 'Client Review') return 'review';
  if (wf === 'Changes Requested') return 'changes';
  return 'building';
}
/** Campaigns a client never sees: Campaign Status Inactive (tests, stopped drafts; Alex 2026-11-30). Pure. */
export const hiddenCampaign = (f: Record<string, unknown>) => val(f[KF.status]) === 'Inactive';
/** The Campaigns page groups, in this order (Paused / Completed starts collapsed). */
export type CampaignGroup = 'approval' | 'live' | 'preparing' | 'done';
export const CAMPAIGN_GROUP: Record<CampaignState, CampaignGroup> = { review: 'approval', live: 'live', changes: 'preparing', building: 'preparing', paused: 'done', finished: 'done' };
export const CAMPAIGN_GROUP_LABEL: Record<CampaignGroup, string> = { approval: 'Waiting for your approval', live: 'Live', preparing: 'Being prepared', done: 'Paused / Completed' };

function campaignRow(c: AirtableRecord) {
  const f = c.fields; const state = campaignState(f);
  return {
    key: opaque(c.id), name: val(f[KF.name]) || 'Campaign', state, label: CAMPAIGN_STATE_LABEL[state], group: CAMPAIGN_GROUP[state],
    contacted: n(f[KF.contacted]), sent: n(f[KF.sent]), replies: n(f[KF.replies]), interested: n(f[KF.interested]), booked: n(f[KF.booked]),
    deliverability: state === 'live' ? deliverabilityOf(n(f[KF.bouncedPct])) : null,
    launch: isoDay(val(f[CX2.launch])), started: isoDay(val(f[KF.startedAt])), finished: isoDay(val(f[KF.completedAt])),
  };
}
const STATE_ORDER: CampaignState[] = ['review', 'live', 'changes', 'building', 'paused', 'finished'];
export function buildCampaigns(mine: Mine) {
  return mine.allCampaigns.map(campaignRow).sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.sent - a.sent || a.name.localeCompare(b.name));
}

/** The Campaigns page: every group in order (empty ones too, the page leaves them out). Pure. */
export function campaignGroups(rows: ReturnType<typeof buildCampaigns>) {
  return (Object.keys(CAMPAIGN_GROUP_LABEL) as CampaignGroup[]).map((g) => ({ key: g, label: CAMPAIGN_GROUP_LABEL[g], collapsed: g === 'done', campaigns: rows.filter((r) => r.group === g) }));
}

/** Campaign Calendar: what launched, launches and finished, by date. */
export function buildCalendar(mine: Mine) {
  const events: { key: string; name: string; what: 'launch' | 'started' | 'finished'; day: string; label: string }[] = [];
  for (const c of mine.allCampaigns.map(campaignRow)) {
    if (c.started) events.push({ key: c.key, name: c.name, what: 'started', day: c.started, label: 'Started sending' });
    else if (c.launch) events.push({ key: c.key, name: c.name, what: 'launch', day: c.launch, label: 'Planned launch' });
    if (c.finished) events.push({ key: c.key, name: c.name, what: 'finished', day: c.finished, label: 'Finished' });
  }
  return events.sort((a, b) => b.day.localeCompare(a.day));
}

function lastFeedbackOf(feedback: AirtableRecord[], emailId: string) {
  return feedback.filter((r) => [val(r.fields[CF.lead]), ...recIds(r.fields[CF.emails])].includes(emailId))
    .sort((a, b) => val(b.fields[CF.created]).localeCompare(val(a.fields[CF.created])))
    .map((r) => ({ key: opaque(r.id), status: val(r.fields[CF.status]), rating: n(r.fields[CF.rating]), comments: val(r.fields[CF.notes]), recording: /^https?:\/\//.test(val(r.fields[CF.link])) ? val(r.fields[CF.link]) : '', newDate: isoDay(val(r.fields[CF.newDate])), date: val(r.fields[CF.created]) }));
}
function dealOf(deals: AirtableRecord[], emailId: string) {
  const d = deals.filter((r) => [val(r.fields[DEAL.lead]), ...recIds(r.fields[DEAL.emails])].includes(emailId)).sort((a, b) => val(b.fields[DEAL.created]).localeCompare(val(a.fields[DEAL.created])))[0];
  return d ? { value: n(d.fields[DEAL.value]), day: isoDay(val(d.fields[DEAL.date])), type: val(d.fields[DEAL.type]), why: val(d.fields[DEAL.why]) } : null;
}
const stageOf = (f: Record<string, unknown>): string => {
  const s = val(f[EF.stage]);
  if ((PIPELINE_STAGES as readonly string[]).includes(s)) return s;
  return bookedAt(f) ? 'Booked Meeting' : 'New Interested';
};

/**
 * Each lead once (2026-11-30, Alex: "two Anne Brown rows"): rows that are the same person are one lead, the row with
 * the newest reply kept. Returns the kept rows and, per kept row, every row id it stands for (their feedback, deals and
 * booking still count). Pure.
 * 2026-12-01 (Ann Brown still twice: an "Untracked Reply" row with no EmailBison lead id and a campaign row with one):
 * rows are grouped when they share ANY key (union-find): the EmailBison lead id, a lead email that is not our own
 * sending inbox (rows holding the inbox are different leads, 2026-11-30 fix), or, only when the email is empty, the
 * same full name + company (both non-empty). Callers pass one client's rows, so the grouping is within the client.
 */
export function dedupeLeads(rows: AirtableRecord[]): { rows: AirtableRecord[]; ids: Map<string, string[]> } {
  const parent = rows.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const firstBy = new Map<string, number>();
  const norm = (x: unknown) => val(x).trim().replace(/\s+/g, ' ').toLowerCase();
  rows.forEach((e, i) => {
    const keys: string[] = [];
    const lid = String(e.fields[LEAD_ID] ?? '').trim();
    if (lid) keys.push(`lead:${lid}`);
    const em = norm(e.fields[EF.leadEmail]);
    if (em && em !== norm(e.fields[EX.inbox])) keys.push(`email:${em}`);
    const name = norm(e.fields[EF.leadName]), company = norm(e.fields[EF.company]);
    if (!em && name && company) keys.push(`person:${name}|${company}`);
    for (const k of keys) {
      const j = firstBy.get(k);
      if (j === undefined) firstBy.set(k, i); else parent[find(i)] = find(j);
    }
  });
  const by = new Map<number, AirtableRecord[]>();
  rows.forEach((e, i) => { const r = find(i); by.set(r, [...(by.get(r) ?? []), e]); });
  const out: AirtableRecord[] = []; const ids = new Map<string, string[]>();
  for (const g of by.values()) {
    const keep = [...g].sort((a, b) => val(b.fields[EF.latestReplyAt]).localeCompare(val(a.fields[EF.latestReplyAt])) || bookedAt(b.fields).localeCompare(bookedAt(a.fields)))[0];
    // The kept row has no booking but a copy has: the booking still shows (a meeting is never lost by the dedupe).
    const booked = bookedAt(keep.fields) ? null : g.map((x) => x.fields).filter((f) => bookedAt(f)).sort((a, b) => bookedAt(b).localeCompare(bookedAt(a)))[0];
    out.push(booked ? { ...keep, fields: { ...keep.fields, [XF.meetingBookedAt]: booked[XF.meetingBookedAt], [XF.callBookedAt]: booked[XF.callBookedAt] } } : keep);
    ids.set(keep.id, g.map((x) => x.id));
  }
  return { rows: out, ids };
}

/**
 * Pipeline: every lead shown to the client, by stage (the Softr kanban), ALL TIME (2026-11-30, Alex: long sales cycles;
 * was the last 12 months). v3 (2026-11-26): each row also carries the start of what they wrote, whether call feedback is
 * due and the last feedback's status and stars, so the Leads tab is one read. 2026-11-30: each lead once (dedupeLeads),
 * and the card shows the campaign and the last reply's date and time.
 */
export function pipelineRows(mine: Mine, now = Date.now()) {
  // Round 2 (speed): feedback and deals indexed once by their Emails row (was a scan of every row per lead).
  const fbBy = new Map<string, AirtableRecord[]>(); const dealBy = new Set<string>();
  for (const r of mine.callFeedback) for (const id of new Set([val(r.fields[CF.lead]), ...recIds(r.fields[CF.emails])])) if (id) fbBy.set(id, [...(fbBy.get(id) ?? []), r]);
  for (const r of mine.deals) for (const id of [val(r.fields[DEAL.lead]), ...recIds(r.fields[DEAL.emails])]) if (id) dealBy.add(id);
  const d = dedupeLeads(mine.emails.filter((e) => visibleLead(e.fields)));
  return d.rows.map((e) => {
    const f = e.fields; const all = d.ids.get(e.id) ?? [e.id];
    const fb = all.flatMap((id) => fbBy.get(id) ?? []).sort((a, b) => val(b.fields[CF.created]).localeCompare(val(a.fields[CF.created]))); const booked = bookedAt(f);
    return {
      key: opaque(e.id), name: val(f[EF.leadName]) || 'Unknown name', company: val(f[EF.company]), campaign: val(f[EF.campaign]), stage: stageOf(f), date: val(f[EF.latestReplyAt]), bookedOn: booked,
      // Round 2: the card is compact; the whole message is on the lead's page.
      message: oneLine(val(f[EF.latestReply]), 140), feedback: fb.length > 0, deal: all.some((id) => dealBy.has(id)),
      feedbackDue: !!booked && callHappened(f, now) && recent(booked, now) && fb.length === 0, lastFeedback: fb[0] ? { status: val(fb[0].fields[CF.status]), rating: n(fb[0].fields[CF.rating]) } : null,
    };
  }).sort((a, b) => (b.bookedOn || b.date).localeCompare(a.bookedOn || a.date));
}
export type PipelineRow = ReturnType<typeof pipelineRows>[number];

/**
 * The Leads pipeline columns (round 2, Alex: "I like the pipeline we had before": the Softr kanban by Pipeline Stage).
 * Only stages the data has (the Emails "Pipeline Stage" choices): there is no Proposal stage. Not moving forward and
 * Lost are one "Closed lost" column.
 */
export const PIPE_COLUMNS = [
  { key: 'new', label: 'New interested', stages: ['New Interested'] },
  { key: 'talking', label: 'In conversation', stages: ['In Conversation'] },
  { key: 'booked', label: 'Meeting booked', stages: ['Booked Meeting'] },
  { key: 'held', label: 'Call done', stages: ['Completed Meeting'] },
  { key: 'won', label: 'Closed won', stages: ['Closed Deal'] },
  { key: 'lost', label: 'Closed lost', stages: ['Closed -- Not Moving Forward', 'Lost'] },
] as const;
export type PipeColumn = (typeof PIPE_COLUMNS)[number]['key'];
/** Cards per column in one answer; "Show more" asks for the next ones (?col=&offset=). */
export const PIPE_PAGE = 30;
export interface PipeFilter { q?: string; due?: boolean }
/** The rows a filter keeps: a name / company / campaign search and "call feedback needed". Pure. */
export function filterRows(rows: PipelineRow[], f: PipeFilter = {}): PipelineRow[] {
  const q = (f.q ?? '').trim().toLowerCase().slice(0, 80);
  return rows.filter((r) => (!q || `${r.name} ${r.company} ${r.campaign}`.toLowerCase().includes(q)) && (!f.due || r.feedbackDue));
}

/**
 * The totals strip on top of Leads (round 2), real data only; a number that cannot be read is null (UNKNOWN). All time
 * (2026-11-30, Alex: long sales cycles).
 *   interested    the leads in the pipeline (positive replies shown to the client, each lead once)
 *   meetings      of them, the ones with a meeting booked (or a stage after it)
 *   toMeetingPct  meetings ÷ interested, a percentage (2026-11-30: "Interested → meeting", replaces "Interested %");
 *                 null with no interested lead
 *   deals, dealValue the deals the client recorded (Close a deal) and their total value, as the client entered it
 *   perMeeting    what the client paid Dulcy (Client Invoices marked paid) ÷ meetings booked; null with no paid
 *                 invoice, no meeting, or invoices in more than one currency
 * Pure.
 */
export function pipelineTotals(mine: Mine, rows: PipelineRow[], now = Date.now()) {
  const meetings = rows.filter((r) => r.bookedOn || BOOKED_STAGES.includes(r.stage)).length;
  const values = mine.deals.map((d) => n(d.fields[DEAL.value]));
  const paid = shownInvoices(mine).filter((i) => billState(i.fields) === 'Paid' && Date.parse(val(i.fields[INV.date])) <= now + DAY);
  const currencies = [...new Set(paid.map((i) => val(i.fields[INV.currency]).toUpperCase() || 'USD'))];
  const paidSum = paid.reduce((a, i) => a + n(i.fields[INV.amount]), 0);
  const perMeeting = paid.length && meetings && currencies.length === 1 && paidSum > 0 ? { value: Math.round(paidSum / meetings), currency: currencies[0], paid: Math.round(paidSum), meetings } : null;
  return {
    interested: rows.length, meetings, deals: values.length, dealValue: values.reduce((a, b) => a + b, 0),
    perMeeting, toMeetingPct: rows.length > 0 ? Math.round((meetings / rows.length) * 1000) / 10 : null,
    range: 'All time' as const,
  };
}

/** One column's cards from `offset` (Show more). Pure. */
export function pipelineColumn(rows: PipelineRow[], key: PipeColumn, offset = 0) {
  const col = PIPE_COLUMNS.find((c) => c.key === key)!;
  const all = rows.filter((r) => (col.stages as readonly string[]).includes(r.stage));
  const start = Math.max(0, Math.min(offset, all.length));
  return { key: col.key, label: col.label, count: all.length, leads: all.slice(start, start + PIPE_PAGE), more: start + PIPE_PAGE < all.length };
}

/**
 * Pipeline: every lead shown to the client, by column (the Softr kanban), all time. Round 2: columns of compact
 * cards (PIPE_PAGE each, the rest on Show more), the totals strip, and the filters on the server (the rows are cached
 * there, so a filter or a page is one quick answer, never a second Airtable read). Pure.
 */
export function buildPipeline(mine: Mine, now = Date.now(), filter: PipeFilter = {}) {
  const all = pipelineRows(mine, now);
  const rows = filterRows(all, filter);
  const won = mine.deals.map((d) => n(d.fields[DEAL.value]));
  return {
    columns: PIPE_COLUMNS.map((c) => pipelineColumn(rows, c.key)),
    total: all.length, shown: rows.length, totals: pipelineTotals(mine, all, now), needFeedback: all.filter((r) => r.feedbackDue).length,
    deals: { count: won.length, value: won.reduce((a, b) => a + b, 0) },
  };
}
/** The Meetings view of Leads: booked meetings, newest first (at most 300). Pure. */
export function buildPipelineMeetings(mine: Mine, now = Date.now(), filter: PipeFilter = {}) {
  const rows = filterRows(pipelineRows(mine, now), filter).filter((r) => r.bookedOn).sort((a, b) => b.bookedOn.localeCompare(a.bookedOn));
  return { meetings: rows.slice(0, 300), count: rows.length };
}

/** One lead (Lead Details Full; 2026-11-30 like the Softr lead page): who (company, campaign, email, LinkedIn, phone;
 *  an empty one is ''), when they replied, the stage, feedback given, the deal. The conversation is leadConversation. */
export function buildLead(mine: Mine, key: string, now = Date.now()) {
  const e = findMine(mine.emails.filter((x) => visibleLead(x.fields)), key);
  if (!e) return null;
  const f = e.fields; const booked = bookedAt(f); const stage = stageOf(f);
  const past = booked ? callHappened(f, now) : false;
  const li = val(f[EX.linkedin]).trim();
  return {
    key, name: val(f[EF.leadName]) || 'Unknown name', company: val(f[EF.company]), email: val(f[EF.leadEmail]), campaign: val(f[EF.campaign]),
    linkedin: /^(https?:\/\/)?([a-z]{2,3}\.)?linkedin\.com\//i.test(li) ? (/^https?:\/\//i.test(li) ? li : `https://${li}`) : '',
    phone: val(f[EF.phone]).slice(0, 40),
    // 2026-12-01: job title and company address are not on the Emails table; the route adds them from the lead's
    // EmailBison record (portalLeadInfo.ts) when they exist. '' = hidden.
    title: '', address: '',
    message: oneLine(val(f[EF.latestReply]), 3000), date: val(f[EF.latestReplyAt]), stage, bookedOn: booked,
    feedback: lastFeedbackOf(mine.callFeedback, e.id), deal: dealOf(mine.deals, e.id),
    canFeedback: !!booked || BOOKED_STAGES.includes(stage), feedbackDue: past && lastFeedbackOf(mine.callFeedback, e.id).length === 0,
    canCloseDeal: dealOf(mine.deals, e.id) === null,
  };
}

/** The EmailBison workspace of one of this client's leads (0 = unknown). Pure. */
export function leadWorkspace(mine: Mine, key: string): number {
  const e = findMine(mine.emails.filter((x) => visibleLead(x.fields)), key);
  const ws = e ? Number(val(e.fields[EF.workspace])) : 0;
  // Only a workspace of this client's own records (the row passed slice(); this is a second check).
  return ws > 0 && mine.group.some((w) => Number(val(w.fields.ID)) === ws) ? ws : 0;
}

/**
 * The conversation on a lead's page (2026-11-30, Alex: "what we said vs what they said, newest at the bottom, like HQ's
 * inbox thread"): the row's Conversation History read on demand for this one lead, through HQ's own thread code
 * (thread.ts buildTimeline), oldest first. Only who, when and the text (no inbox address, no sender, no AI marks).
 */
export async function leadConversation(at: Pick<HqAirtable, 'get'>, mine: Mine, key: string): Promise<{ who: 'us' | 'them'; at: string; body: string }[]> {
  const e = findMine(mine.emails.filter((x) => visibleLead(x.fields)), key);
  if (!e) return [];
  const r = await at.get(EMAILS, e.id, [EF.history, EF.latestReply, EF.latestReplyAt, EF.leadEmail]).catch(() => null);
  const f = r?.fields ?? e.fields;
  const msgs = buildTimeline(val(f[EF.history]), { prospectEmail: val(f[EF.leadEmail]), latest: val(f[EF.latestReply]), latestAt: val(f[EF.latestReplyAt]) });
  return msgs.filter((m) => m.body.trim()).slice(-60).map((m) => ({ who: m.who === 'us' ? 'us' as const : 'them' as const, at: m.at, body: m.body.slice(0, 6000) }));
}

/** Call Feedback: booked calls that already happened with no feedback yet (90 days), and feedback given. */
export function buildFeedback(mine: Mine, now = Date.now()) {
  const missing = dedupeLeads(mine.emails).rows.filter((e) => e.fields[EF.dnc] !== true && bookedAt(e.fields) && callHappened(e.fields, now) && recent(bookedAt(e.fields), now) && lastFeedbackOf(mine.callFeedback, e.id).length === 0)
    .map((e) => ({ key: opaque(e.id), name: val(e.fields[EF.leadName]) || 'Unknown name', company: val(e.fields[EF.company]), bookedOn: bookedAt(e.fields) }))
    .sort((a, b) => b.bookedOn.localeCompare(a.bookedOn));
  const byId = new Map(mine.emails.map((e) => [e.id, e]));
  const given = mine.callFeedback.map((r) => {
    const lead = [val(r.fields[CF.lead]), ...recIds(r.fields[CF.emails])].map((id) => byId.get(id)).find(Boolean);
    return { key: opaque(r.id), lead: lead ? opaque(lead.id) : '', name: lead ? val(lead.fields[EF.leadName]) || 'Unknown name' : 'A lead', company: lead ? val(lead.fields[EF.company]) : '', status: val(r.fields[CF.status]), rating: n(r.fields[CF.rating]), comments: val(r.fields[CF.notes]), date: val(r.fields[CF.created]) };
  }).sort((a, b) => b.date.localeCompare(a.date));
  return { missing, given, choices: CALL_STATUS };
}

export function buildTasks(mine: Mine) {
  const st = (s: string): 'open' | 'blocked' | 'done' => (s === 'Done' ? 'done' : s === 'Blocked' ? 'blocked' : 'open');
  const order = { open: 0, blocked: 1, done: 2 } as const;
  return mine.tasks.map((t) => ({ key: opaque(t.id), name: val(t.fields[TASK.name]) || 'Task', details: txt(t.fields[TASK.description]), stage: st(val(t.fields[TASK.stage])), updated: val(t.fields[TASK.modified]), files: files(t.fields[TASK.attachments]) }))
    .sort((a, b) => order[a.stage] - order[b.stage] || b.updated.localeCompare(a.updated));
}

export function buildDocuments(mine: Mine) {
  return mine.documents.map((d) => ({ key: opaque(d.id), title: val(d.fields[DOC.title]) || 'Document', details: txt(d.fields[DOC.description]), by: val(d.fields[DOC.uploadedBy]) === 'Client' ? 'you' as const : 'dulcy' as const, updated: val(d.fields[DOC.modified]), files: files(d.fields[DOC.attachments]) }))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

/**
 * Which kind of call with Dulcy a Client Meetings row is (round 2, Alex 2026-11-30: clients book "Talk with Alexander"
 * and "Sales Training with Alexander"). The table has no type or event-name field, so only the Meeting Title can tell:
 * the Calendly event names ("<Name>: Talk with Alexander", "… Sales Training …"). null = UNKNOWN (e.g. "Dulcy Meeting",
 * "Pat and Alexander Woung": Fathom / Google titles). Pure.
 */
export type MeetingKind = 'call' | 'training';
export function meetingKind(title: string): MeetingKind | null {
  const t = title.toLowerCase();
  if (/\btraining\b/.test(t)) return 'training';
  if (/\btalk with (alexander|alex|dulcy)\b/.test(t)) return 'call';
  return null;
}
export function buildOurMeetings(mine: Mine, now = new Date()) {
  const today = etDay(now.getTime());
  const rows = mine.meetings.map((m) => ({ key: opaque(m.id), kind: meetingKind(val(m.fields[MEET.title])), title: val(m.fields[MEET.title]) || 'Meeting with Dulcy', summary: txt(m.fields[MEET.summary]), day: isoDay(val(m.fields[MEET.date])), at: /T\d\d:\d\d/.test(val(m.fields[MEET.date])) ? val(m.fields[MEET.date]) : '', recording: /^https:\/\//.test(val(m.fields[MEET.recording])) ? val(m.fields[MEET.recording]) : '' }));
  return { upcoming: rows.filter((r) => r.day && r.day >= today).sort((a, b) => a.day.localeCompare(b.day)), past: rows.filter((r) => !r.day || r.day < today).sort((a, b) => b.day.localeCompare(a.day)) };
}

const BILL_HIDDEN = ['Draft', 'Reserved', 'Needs Review', 'Uncertain'];
/** A Xero invoice ID (a UUID). */
export const XERO_INVOICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const billState = (f: Record<string, unknown>) => { const s = val(f[INV.status]); if (s === 'Paid') return 'Paid'; if (s === 'Awaiting Payment') return 'Due'; if (s === 'Voided') return 'Cancelled'; return val(f[INV.type]) === 'Unpaid' ? 'Unpaid' : 'Paid'; };
const shownInvoices = (mine: Mine) => mine.invoices.filter((i) => !BILL_HIDDEN.includes(val(i.fields[INV.status])));
/**
 * Billing. Round 2 (Alex: "each invoice should link its PDF"): view = 'invoice' when the row has a Xero Invoice ID and
 * Xero is connected (the portal then asks Xero for the invoice's public page, GET /portal/invoice/<key>); '' = no
 * receipt to show. The table has no PDF attachment field and no public online-invoice URL (see INV). Pure.
 */
export function buildBilling(mine: Mine, xero = false) {
  return shownInvoices(mine)
    .map((i) => ({ key: opaque(i.id), number: val(i.fields[INV.id]), amount: n(i.fields[INV.amount]), currency: val(i.fields[INV.currency]) || 'USD', day: isoDay(val(i.fields[INV.date])), state: billState(i.fields), from: isoDay(val(i.fields[INV.periodStart])), to: isoDay(val(i.fields[INV.periodEnd])),
      view: xero && XERO_INVOICE_ID.test(val(i.fields[INV.xeroId])) && billState(i.fields) !== 'Cancelled' ? 'invoice' as const : '' as const }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

/**
 * "View invoice": the public Xero page of one of this client's own invoices (Xero's OnlineInvoice, read only). The
 * invoice is found by the browser's key among the client's rows only; the Xero ID never leaves the server. Returns the
 * https://in.xero.com/… address, or why there is none.
 */
export async function invoiceLink(mine: Mine, key: string, xero: { get(path: string): Promise<any> } | undefined): Promise<{ status: number; url?: string; error?: string }> {
  const i = findMine(shownInvoices(mine), key);
  if (!i) return { status: 404, error: 'That invoice is not in your portal.' };
  const id = val(i.fields[INV.xeroId]);
  if (!xero || !XERO_INVOICE_ID.test(id)) return { status: 404, error: 'This invoice has no online copy yet. Ask your Dulcy team for the PDF.' };
  try {
    const j = await xero.get(`Invoices/${id}/OnlineInvoice`);
    const url = String(j?.OnlineInvoices?.[0]?.OnlineInvoiceUrl ?? '');
    if (/^https:\/\/in\.xero\.com\/[^\s"'<>]+$/.test(url)) return { status: 200, url };
    return { status: 404, error: 'This invoice has no online copy yet. Ask your Dulcy team for the PDF.' };
  } catch { return { status: 502, error: 'We could not open the invoice right now. Please try again in a minute.' }; }
}

/** The client's notifications without the types it switched off (clientNotifyPrefs.ts). Pure. */
export const notesFor = (rows: AirtableRecord[], prefs: NotifyPrefs) => filterByPrefs(rows, prefs, (x) => ({ type: val(x.fields[NOTE.type]), title: val(x.fields[NOTE.title]) }));

/** What a notification opens in the portal ("View"): a hash path, or null when there is nothing to open. */
export interface NoteTarget { path: string; label: string }
/** The name or campaign a notification is about: "New Interested Lead - Ann Brown (Email)" → "Ann Brown". Pure. */
export function noteSubject(title: string): string {
  const i = title.indexOf(' - ');
  return (i < 0 ? '' : title.slice(i + 3)).replace(/\s*\((Email|LinkedIn|SMS|Call|AI Caller|Phone)\)\s*$/i, '').trim();
}
const lc = (x: string) => x.trim().replace(/\s+/g, ' ').toLowerCase();
/**
 * Where a notification leads (2026-12-01, Alex: "New interested lead: Anne Brown opens that lead; a meeting opens the
 * meeting; a campaign opens its review page"). The rows have no link to the lead or campaign, so it is matched by the
 * name in the title among THIS client's own leads and campaigns only; no match = the list it belongs to. Pure.
 */
export function noteTarget(mine: Pick<Mine, 'emails' | 'allCampaigns'>, type: string, title: string): NoteTarget | null {
  const k = noteKeyOf(type, title);
  const who = lc(noteSubject(title));
  if (k === 'interested' || k === 'meetings') {
    const feedback = /feedback/i.test(type) || /feedback/i.test(title);
    const lead = who ? dedupeLeads(mine.emails.filter((x) => visibleLead(x.fields))).rows
      .find((e) => lc(val(e.fields[EF.leadName])) === who || lc(val(e.fields[EF.leadEmail])) === who || lc(val(e.fields[EF.company])) === who) : undefined;
    if (lead) return { path: `lead/${opaque(lead.id)}${feedback ? '/feedback' : ''}`, label: feedback ? 'Give feedback' : k === 'meetings' ? 'View meeting' : 'View lead' };
    return k === 'meetings' ? { path: 'leads/meetings', label: 'View meetings' } : { path: 'leads', label: 'View leads' };
  }
  if (k === 'campaignReview' || k === 'campaignStatus') {
    const c = who ? mine.allCampaigns.find((x) => lc(val(x.fields[KF.name])) === who) : undefined;
    if (c) { const review = campaignState(c.fields) === 'review'; return { path: `campaign/${opaque(c.id)}${review ? '/review' : ''}`, label: review ? 'Review campaign' : 'View campaign' }; }
    return { path: 'campaigns', label: 'View campaigns' };
  }
  if (k === 'tasks') return { path: 'tasks', label: 'View tasks' };
  if (k === 'documents') return { path: 'account/documents', label: 'View documents' };
  return null;
}

export function buildNotifications(mine: Mine) {
  return mine.notifications.map((x) => {
    const title = val(x.fields[NOTE.title]) || 'Update', kind = val(x.fields[NOTE.type]) || 'System';
    return { key: opaque(x.id), title, message: val(x.fields[NOTE.message]), kind, date: val(x.fields[NOTE.created]), open: noteTarget(mine, kind, title) };
  }).sort((a, b) => b.date.localeCompare(a.date));
}

const periodRows = (rows: AirtableRecord[], F: Record<string, string>, pick: (f: Record<string, unknown>) => Record<string, number>) =>
  PERIODS.map((p) => { const r = rows.find((x) => val(x.fields[F.period]) === p); return r ? { period: p, ...pick(r.fields), updated: val(r.fields[F.updated]) } : null; }).filter(Boolean);

export function buildEmailResults(mine: Mine) {
  const periods = periodRows(mine.emailOverview, EAO, (f) => ({ contacted: n(f[EAO.contacted]), sent: n(f[EAO.sent]), replies: n(f[EAO.replies]), interested: n(f[EAO.interested]), booked: n(f[EAO.booked]) }));
  const campaigns = buildCampaigns(mine).filter((c) => c.sent > 0 || c.state === 'live');
  const total = campaigns.reduce((a, c) => ({ contacted: a.contacted + c.contacted, sent: a.sent + c.sent, replies: a.replies + c.replies, interested: a.interested + c.interested, booked: a.booked + c.booked }), { contacted: 0, sent: 0, replies: 0, interested: 0, booked: 0 });
  const active = mine.group.some((w) => w.fields['Cold Email'] === true) || campaigns.length > 0 || periods.length > 0;
  return { active, periods, total, campaigns, health: healthText(liveCampaigns(mine).map((x) => x.deliverability)) };
}

export function buildLinkedin(mine: Mine) {
  const periods = periodRows(mine.linkedinOverview, LAO, (f) => ({ sent: n(f[LAO.sent]), accepted: n(f[LAO.accepted]), messages: n(f[LAO.messages]), replies: n(f[LAO.replies]), booked: n(f[LAO.booked]) }));
  const campaigns = mine.linkedinCampaigns.map((c) => ({ key: opaque(c.id), name: val(c.fields[LIC.name]) || 'LinkedIn campaign', status: val(c.fields[LIC.status]) || 'Drafted', leads: n(c.fields[LIC.leads]), sent: n(c.fields[LIC.sent]), accepted: n(c.fields[LIC.accepted]), replies: n(c.fields[LIC.replies]), booked: n(c.fields[LIC.booked]) }));
  const active = mine.group.some((w) => w.fields.LinkedIn === true) || campaigns.length > 0 || periods.some((p: any) => p.sent > 0);
  return { active, periods, campaigns };
}

export function buildAiCaller(mine: Mine) {
  const sum = (k: string) => mine.group.reduce((a, w) => a + n(w.fields[k]), 0);
  const calls = sum('Calls Made'), answered = sum('Answered Calls'), interested = sum('Interested Calls');
  return { active: mine.group.some((w) => w.fields['AI Employee'] === true) || calls > 0, calls, answered, interested };
}

/** Implementation Pathway: the steps the data can prove. */
export function buildPathway(mine: Mine) {
  const states = mine.allCampaigns.map((c) => campaignState(c.fields));
  const steps = [
    { step: 'Your portal is set up', done: true },
    { step: 'Onboarding form filled in', done: mine.group.some((w) => w.fields.Onboarding_form_submitted === true) },
    { step: 'First campaign ready for your review', done: states.some((s) => s !== 'building') },
    { step: 'First campaign live', done: states.some((s) => s === 'live' || s === 'finished' || s === 'paused') },
    { step: 'First meeting booked', done: mine.emails.some((e) => !!bookedAt(e.fields)) },
  ];
  const done = steps.filter((s) => s.done).length;
  // Round 2 (Alex: "at the front when they first get started"): on Home until the first campaign is live (or every
  // step is done, whichever comes first); after that it lives in Account only.
  const firstLive = steps[3].done;
  return { steps, done, next: steps.find((s) => !s.done)?.step ?? '', onHome: !firstLive && done < steps.length };
}

/**
 * What waits on the client (v3 Home "Needs you"): open tasks (Mark done), campaigns waiting for their
 * review, booked calls that happened with no feedback yet, and the onboarding form when it is linked
 * but not submitted yet (Workspace IDs Onboarding_form_submitted, as Getting started uses).
 */
export function needsOf(mine: Mine, now = new Date()) {
  const tasks = buildTasks(mine).filter((t) => t.stage !== 'done');
  const review = buildCampaigns(mine).filter((c) => c.state === 'review').map((c) => ({ key: c.key, name: c.name }));
  const feedback = buildFeedback(mine, now.getTime()).missing;
  const onboarding = mine.group.some((w) => recIds(w.fields.Onboarding).length > 0) && !mine.group.some((w) => w.fields.Onboarding_form_submitted === true);
  return { tasks, review, feedback, onboarding, count: tasks.length + review.length + feedback.length + (onboarding ? 1 : 0) };
}

/**
 * The last 30 days against the 30 days before, from the analytics rows Softr charted ("Last 30
 * days" and "Last 60 days": the 30 before = 60 minus 30). null when there is no "Last 30 days" row.
 */
function window30(rows: AirtableRecord[], F: Record<string, string>, pick: (f: Record<string, unknown>) => Record<string, number>) {
  const p30 = rows.find((r) => val(r.fields[F.period]) === 'Last 30 days');
  if (!p30) return null;
  const p60 = rows.find((r) => val(r.fields[F.period]) === 'Last 60 days');
  const now = pick(p30.fields);
  const before = p60 ? Object.fromEntries(Object.entries(pick(p60.fields)).map(([k, v]) => [k, Math.max(0, v - (now[k] ?? 0))])) : null;
  return { label: 'Last 30 days', now, before };
}
/** Home results for the channels that are on for this client only (an off channel is null, never an empty section). */
export function homeResults(mine: Mine) {
  const em = buildEmailResults(mine), li = buildLinkedin(mine), ai = buildAiCaller(mine);
  const emailPick = (f: Record<string, unknown>) => ({ sent: n(f[EAO.sent]), replies: n(f[EAO.replies]), interested: n(f[EAO.interested]), booked: n(f[EAO.booked]) });
  const liPick = (f: Record<string, unknown>) => ({ sent: n(f[LAO.sent]), accepted: n(f[LAO.accepted]), replies: n(f[LAO.replies]), booked: n(f[LAO.booked]) });
  const liTotal = li.campaigns.reduce((a, c) => ({ sent: a.sent + c.sent, accepted: a.accepted + c.accepted, replies: a.replies + c.replies, booked: a.booked + c.booked }), { sent: 0, accepted: 0, replies: 0, booked: 0 });
  const email = em.active ? (window30(mine.emailOverview, EAO, emailPick) ?? { label: 'All time', now: { sent: em.total.sent, replies: em.total.replies, interested: em.total.interested, booked: em.total.booked }, before: null }) : null;
  return {
    // 2026-11-30: "Emails per meeting" (emails sent ÷ meetings booked, as HQ shows it: "1 meeting per 1,240 emails"); null with 0 meetings.
    email: email ? { ...email, perMeeting: email.now.booked > 0 && email.now.sent > 0 ? Math.round(email.now.sent / email.now.booked) : null, health: em.health } : null,
    linkedin: li.active ? (window30(mine.linkedinOverview, LAO, liPick) ?? { label: 'All time', now: liTotal, before: null }) : null,
    aiCaller: ai.active ? { label: 'All time', calls: ai.calls, answered: ai.answered, interested: ai.interested } : null,
    directMail: mine.group.some((w) => w.fields['Direct Mail'] === true),
  };
}

type NextMeeting = { title: string; day: string; at?: string } | null;
/** The next booked call of each kind (upcoming = soonest first). Pure. */
export function nextMeetings(upcoming: ReturnType<typeof buildOurMeetings>['upcoming']): { call: NextMeeting; training: NextMeeting; other: NextMeeting } {
  const pick = (k: MeetingKind | null) => { const m = upcoming.find((x) => x.kind === k); return m ? { title: m.title, day: m.day, ...(m.at ? { at: m.at } : {}) } : null; };
  return { call: pick('call'), training: pick('training'), other: pick(null) };
}

/** "in the last 30 days" / "this month" / "so far" / "in Q4 2026": the period of the tiles, said in a sentence. Pure. */
export function periodPhrase(label: string): string {
  const l = label.trim();
  if (/^all time$/i.test(l)) return 'so far';
  if (/^this /i.test(l)) return l.toLowerCase();
  if (/^last /i.test(l)) return `in the ${l.toLowerCase()}`;
  return / to /.test(l) ? `from ${l}` : `in ${l}`;
}
/**
 * The Home headline ("Is it working?") from the SAME numbers and period as the tiles under it, so it never contradicts
 * them (2026-12-01). Meetings first, then interested replies, then live campaigns. Pure.
 */
export function homeVerdict(t: { interested: number; booked: number; label: string }, live: number): string {
  const when = periodPhrase(t.label);
  if (t.booked > 0) return `Yes. ${plural(t.booked, 'meeting', 'meetings')} booked for you ${when}.`;
  if (t.interested > 0) return `${plural(t.interested, 'interested reply', 'interested replies')} ${when}. Meetings come next.`;
  if (live > 0) return `Your ${live === 1 ? 'campaign is' : `${live} campaigns are`} live. New replies show up here as soon as they come in.`;
  return 'Your first campaign is being prepared.';
}

/** Home: "is this working?" in five seconds. */
export function buildHome(mine: Mine, user: HqUser, now = new Date()) {
  const month = mine.emails.filter((e) => e.fields[EF.dnc] !== true);
  const interested = month.filter((e) => isPositive(e.fields) && inMonth(val(e.fields[EF.latestReplyAt]), now)).length;
  const booked = month.filter((e) => inMonth(bookedAt(e.fields), now)).length;
  const live = mine.campaigns.length;
  const last30 = mine.emailOverview.find((r) => val(r.fields[EAO.period]) === 'Last 30 days');
  const sent30 = last30 ? n(last30.fields[EAO.sent]) : mine.campaigns.reduce((a, c) => a + n(c.fields[KF.sent]), 0);
  // 2026-12-01 (the headline said "1 interested reply this month" over tiles showing 17 interested in the last 30
  // days): the headline reads the same period and numbers as the tiles below it (results.email, "Last 30 days" by
  // default). The calendar month is used only when no email tiles show.
  const results = homeResults(mine);
  const tile = results.email ? { interested: results.email.now.interested, booked: results.email.now.booked, label: results.email.label } : null;
  const verdict = homeVerdict(tile ?? { interested, booked, label: 'This month' }, live);
  const our = buildOurMeetings(mine, now);
  const latestProspect = mine.emails.filter((e) => bookedAt(e.fields) && e.fields[EF.dnc] !== true).sort((a, b) => bookedAt(b.fields).localeCompare(bookedAt(a.fields)))[0];
  const tasks = buildTasks(mine).filter((t) => t.stage !== 'done');
  const review = mine.allCampaigns.filter((c) => campaignState(c.fields) === 'review').length;
  const feedback = buildFeedback(mine, now.getTime()).missing.length;
  return {
    hello: user.name, client: groupName(mine.group), verdict,
    month: { interested, booked, live, sent30 },
    next: our.upcoming[0] ? { title: our.upcoming[0].title, day: our.upcoming[0].day, at: our.upcoming[0].at } : null,
    // Round 2: the next booked call of each kind (Talk with Alexander, Sales training); a booked call whose kind the
    // title does not tell is "other" (kind UNKNOWN), shown as "Next meeting".
    meetings: nextMeetings(our.upcoming),
    // Round 2: Getting started on Home while the client is new (buildPathway onHome).
    pathway: buildPathway(mine),
    lastBooked: latestProspect ? { key: opaque(latestProspect.id), name: val(latestProspect.fields[EF.leadName]) || 'Unknown name', company: val(latestProspect.fields[EF.company]), bookedOn: bookedAt(latestProspect.fields) } : null,
    tasks: { open: tasks.length, top: tasks.slice(0, 3).map((t) => ({ key: t.key, name: t.name, stage: t.stage })) },
    todo: { review, feedback, unread: mine.notifications.length },
    health: healthText(liveCampaigns(mine).map((x) => x.deliverability)),
    // v3 (2026-11-26): the one-scroll Home reads everything it shows from this one answer.
    needs: needsOf(mine, now),
    results,
    campaigns: buildCampaigns(mine).filter((c) => c.group !== 'done').map((c) => ({ key: c.key, name: c.name, state: c.state, label: c.label, group: c.group, sent: c.sent, replies: c.replies, interested: c.interested, booked: c.booked })),
    finishedCampaigns: buildCampaigns(mine).filter((c) => c.group === 'done').length,
  };
}

/** meeting = "Talk with Alexander", training = "Sales Training with Alexander" (round 2), esp = send.dulcy.io. */
export interface PortalLinks { meeting: string; esp: string; partnership: string; contact?: string; training?: string }
/** The shell: client name, which channels to show as active, outside links, badge counts. */
export function buildSession(mine: Mine, user: HqUser, go: PortalLinks, now = new Date()) {
  return {
    user: { email: user.email, name: user.name, role: 'client' as const }, client: { name: groupName(mine.group) },
    channels: { email: buildEmailResults(mine).active, linkedin: buildLinkedin(mine).active, aiCaller: buildAiCaller(mine).active, directMail: mine.group.some((w) => w.fields['Direct Mail'] === true) },
    go: { ...go, contact: go.contact || 'scale@dulcy.io', training: go.training || '' }, badges: { unread: mine.notifications.length, tasks: buildTasks(mine).filter((t) => t.stage === 'open').length, review: mine.allCampaigns.filter((c) => campaignState(c.fields) === 'review').length, feedback: buildFeedback(mine, now.getTime()).missing.length, needs: needsOf(mine, now).count },
  };
}

// ---------- on demand (one client, never cached) ----------
const TARGETING = [{ k: 'industries', id: CX2.industries, label: 'Industries' }, { k: 'geo', id: CX2.geo, label: 'Locations' }, { k: 'size', id: CX2.size, label: 'Company size' }, { k: 'titles', id: CX2.titles, label: 'Job titles' }] as const;
/**
 * The campaign's lead list for the review page (Alex 2026-12-04: the client sees the list, its basic filters, the ICP and
 * the Google Sheet before approving): the first linked Lead List's name, ICP sentence and plain filters; the lead count
 * and sheet link from the campaign's own lookups. null when no list is linked. Filters left at a default are not shown.
 */
export async function campaignList(at: Pick<HqAirtable, 'get'>, d: Record<string, unknown>) {
  const ids = (Array.isArray(d[CX2.lists]) ? (d[CX2.lists] as unknown[]) : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
  if (!ids.length) return null;
  const ll = (await at.get(LEAD_LISTS_T, ids[0], Object.values(LLF)).catch(() => null))?.fields ?? null;
  const first = (v: unknown) => (Array.isArray(v) ? val(v[0]) : val(v));
  const link = first(d[CX2.listLink]);
  const leads = Number(first(d[CX2.leads]));
  return {
    name: ll ? val(ll[LLF.name]) : '',
    leads: Number.isFinite(leads) && leads > 0 ? leads : null,
    link: /^https:\/\/docs\.google\.com\//.test(link) ? link : '',
    // The ICP sentence only: no "Exclude / left out" part (Alex 2026-12-04: "I don't need the what we left out").
    icp: ll ? txt(ll[LLF.icp]).split(/\s*Exclude:/i)[0].trim() : '',
    ...listRows(ll, txt(d[CX2.titles])),
  };
}

/** "Keep: owner, CEO … Cut: nurses …" (lines or one sentence) → "owner, CEO, …" (the Keep part only); other text as it is. Pure. */
export function keepTitles(raw: string): string {
  const s = String(raw ?? '').trim();
  const m = /Keep:\s*([\s\S]*?)(?:\s*\bCut:|$)/i.exec(s);
  // One-sentence form (2026-12-04, MJJ): "Keep: A, B, C. Cut: …" — the Keep list ends at its first full stop.
  const body = m ? (m[1].includes('\n') ? m[1] : m[1].split(/\.\s/)[0]) : s;
  const items = body.split(/\n|,|(?:^|\s)-\s+/).map((x) => x.replace(/^[-•\s]+/, '').replace(/\s*\([^)]*\)/g, '').replace(/\.$/, '').trim())
    .filter((x) => x && !/^direct (emails|contacts) only$/i.test(x));
  return items.length > 1 ? items.join(', ') : (items[0] ?? '');
}

/** A lookalike list has no industry filter: its search phrases stand in ("fine jewelry brand, 18K gold jewelry"). Pure. */
export function phraseIndustries(companyJson: string): string {
  let o: Record<string, any> = {};
  try { o = JSON.parse(companyJson || '{}') ?? {}; } catch { /* not JSON */ }
  const parts = (Array.isArray(o.phrase_match) ? o.phrase_match : []).flatMap((p: unknown) => String(p ?? '').replace(/[()"]/g, '').split(/\s+(?:OR|AND)\s+/))
    .map((x: string) => x.trim()).filter(Boolean);
  const seen = new Set<string>();
  const uniq = (parts as string[]).filter((x) => !seen.has(x.toLowerCase()) && !!seen.add(x.toLowerCase())).slice(0, 6);
  return uniq.map((x) => x[0].toUpperCase() + x.slice(1)).join(', ');
}

/** The old Softr review's rows (Alex 2026-12-04): Target Industries, Geographic Targeting, Company Size, Target Titles. '' = not set. Pure. */
export function listRows(ll: Record<string, unknown> | null, campaignTitles = ''): { industries: string; geo: string; size: string; titles: string } {
  const rows = ll ? audienceRows(ll) : [];
  const get = (k: string) => { const r = rows.find((x) => x.key === k); return r?.set ? r.value : ''; };
  const ind = ll ? industriesOf(txt(ll[LLF.companyJson])).included : '';
  const geo = [get('companyGeo'), get('contactGeo')].filter(Boolean).join(' · ').replace(/\bUS\b/g, 'United States').replace(/\bGB\b/g, 'United Kingdom');
  const size = [get('size'), get('revenue')].filter(Boolean).join(' · ');
  return { industries: ind || get('industries') || (ll ? phraseIndustries(txt(ll[LLF.companyJson])) : ''), geo, size: size || (ll ? 'No size limit' : ''), titles: keepTitles(get('titles') || campaignTitles) };
}

/** One campaign: the plan (thesis, targeting), the emails for review, the numbers, the client's last answer. */
export async function campaignDetail(at: Pick<HqAirtable, 'get'>, mine: Mine, key: string) {
  const c = findMine(mine.allCampaigns, key);
  if (!c) return null;
  const fields = [CX2.thesis, CX2.approach, ...TARGETING.map((t) => t.id), ...CC.review.flatMap((r) => [r.subject, r.body]), CC.clientFeedback, CC.selectChanges, CC.reviewFeedback, CC.additionalContext, CX2.lists, CX2.leads, CX2.listLink];
  const d = (await at.get(CAMPAIGNS_T, c.id, fields))?.fields ?? {};
  const row = campaignRow(c);
  return {
    // Never the internal plan (other clients' results, proof notes): only its client-safe part (Alex 2026-12-04).
    ...row, approach: val(d[CX2.approach]), thesis: clientWhy(txt(d[CX2.thesis])),
    targeting: TARGETING.map((t) => ({ what: t.label, value: txt(d[t.id]) })).filter((t) => t.value),
    // The copy as the client reads it: spintax shows its first option (Alex 2026-12-04: "the copy in the non-spintax version").
    emails: CC.review.map((r, i) => ({ step: i + 1, subject: despin(subjectText(val(d[r.subject]))), body: despin(txt(d[r.body])) })).filter((e) => e.subject || e.body),
    list: await campaignList(at, d),
    answer: { feedback: txt(d[CC.clientFeedback]), changes: txt(d[CC.selectChanges]), comments: txt(d[CC.reviewFeedback]), context: txt(d[CC.additionalContext]) },
    canReview: row.state === 'review',
    choices: { feedback: REVIEW_FEEDBACK, changes: REVIEW_CHANGES, targeting: TARGETING_CHOICES },
  };
}

/** Access & Credentials: the Logins text of this client's own Workspace IDs records (read at once). Never cached, never logged. */
export async function accessDetail(at: Pick<HqAirtable, 'get'>, mine: Mine) {
  const got = await Promise.all(mine.group.map((w) => at.get(WORKSPACES, w.id, [WS_LOGINS])));
  const blocks = mine.group.map((w, i) => ({ label: val(w.fields.Name), text: txt(got[i]?.fields[WS_LOGINS]) })).filter((b) => b.text);
  return { blocks: blocks.length > 1 ? blocks : blocks.map((b) => ({ ...b, label: '' })) };
}

/** The client's Onboarding record: linked from its Workspace IDs, and linked back to this client only (links read at once). */
async function readOnboarding(at: Pick<HqAirtable, 'get'>, group: AirtableRecord[]): Promise<AirtableRecord | null> {
  const groupIds = new Set(group.map((w) => w.id));
  const ids = [...new Set(group.flatMap((w) => recIds(w.fields.Onboarding)))];
  const got = await Promise.all(ids.map((id) => at.get(T.onboarding, id, [ONB_CLIENT, ...ONBOARDING_EDITABLE.map((f) => f.id)])));
  return got.find((r) => { const back = recIds(r?.fields[ONB_CLIENT]); return !!r && back.length > 0 && back.every((x) => groupIds.has(x)); }) ?? null;
}
/** Fresh (a write needs the record as it is now). */
export const onboardingRecord = (at: Pick<HqAirtable, 'get'>, mine: Mine) => readOnboarding(at, mine.group);
/** The answers page: cached per client like the tables (2026-11-30: it took 10+ s); a save drops the copy. */
export async function onboardingDetail(at: Pick<HqAirtable, 'get'>, mine: Mine) {
  const c = clientCache(mine.group[0].id);
  const r = await cachedRead(c.onboarding, () => readOnboarding(at, mine.group), ttl(), PORTAL_CACHE_MS);
  // 2026-12-01 (Alex): exactly the questions the live form asks today, in its order and sections (onboardingQuestions.ts,
  // the one shared list); a question it no longer asks, an internal field or a credential is never shown.
  const sections = onboardingAnswers(r ? r.fields : null);
  return {
    ready: !!r,
    sections: sections.map((s) => ({ title: s.section, count: s.questions.length })),
    fields: sections.flatMap((s) => s.questions.map((q) => ({ ...q, group: s.section }))),
  };
}

const NOT_SET_UP = { status: 404, body: { error: 'Your account is not linked to a client yet. Please contact your Dulcy team.' } };
const WORDS = ['me', 'overview', 'leads', 'meetings', 'session', 'home', 'email', 'linkedin', 'ai-caller', 'campaigns', 'campaign', 'calendar', 'pipeline', 'lead', 'feedback', 'tasks', 'documents', 'our-meetings', 'billing', 'notifications', 'access', 'onboarding', 'pathway', 'invoice'];
const KEYED = new Set(['campaign', 'lead', 'invoice']);

/** Round 2: the query a portal read may carry (the Leads page's filters and pages; Xero for "View receipt"). */
export interface PortalReadOpts { query?: URLSearchParams; xero?: { get(path: string): Promise<any> }; bisonLead?: BisonLeadRead }
const COLS = new Set<string>(PIPE_COLUMNS.map((c) => c.key));
/** The Leads filters from the query (bounded). Pure. */
const pipeFilter = (q?: URLSearchParams): PipeFilter => ({ q: (q?.get('q') ?? '').slice(0, 80), due: q?.get('due') === '1' });

/**
 * GET /hq/api/portal/<word>[/<key>] for a client session. The client is user.clientRec (from the
 * session); nothing in the path or query can change it. Returns the status and the body to send.
 */
export async function portalRoute(at: Pick<HqAirtable, 'list' | 'get'>, user: HqUser, sub: string, links: PortalLinks = { meeting: '', esp: '', partnership: '', contact: 'scale@dulcy.io' }, prefs?: NotifyPrefs, opts: PortalReadOpts = {}): Promise<{ status: number; body: unknown }> {
  if (user.role !== 'client' || !user.clientRec) return { status: 403, body: { error: 'The portal is for client logins.' } };
  const rec = user.clientRec;
  const [, word = '', key = ''] = sub.split('/');
  if (!WORDS.includes(word) || (KEYED.has(word) ? !KEY_RE.test(key) : key !== '') || sub.split('/').length > 3) return { status: 404, body: { error: 'not found' } };
  if (word === 'me') {
    const g = groupOf(await cachedWs(at), rec);
    return g ? { status: 200, body: { user: { email: user.email, name: user.name, role: 'client' as const }, client: { name: groupName(g) } } } : NOT_SET_UP;
  }
  // Only the tables this page shows (PARTS_FOR); the session also starts Home's last table, so Home is ready next.
  if (word === 'session') void clientSource(at, rec, PARTS_FOR.home).catch(() => undefined);
  const src = await clientSource(at, rec, PARTS_FOR[word] ?? ALL_PARTS);
  if (!src) return NOT_SET_UP;
  if (word === 'overview') { const o = buildOverview(src, rec); return o ? { status: 200, body: o } : NOT_SET_UP; }
  if (word === 'leads') { const l = buildLeads(src, rec); return l ? { status: 200, body: { leads: l, days: PORTAL_DAYS, readAt: src.readAt } } : NOT_SET_UP; }
  if (word === 'meetings') { const m = buildMeetings(src, rec); return m ? { status: 200, body: { meetings: m, days: PORTAL_DAYS, readAt: src.readAt } } : NOT_SET_UP; }
  const sliced = slice(src, rec);
  if (!sliced) return NOT_SET_UP;
  // The client's notification settings (2026-11-30): a type it switched off is not in its list or its "N new" counts.
  const mine = prefs ? { ...sliced, notifications: notesFor(sliced.notifications, prefs) } : sliced;
  const ok = (body: unknown) => ({ status: 200, body });
  const gone = { status: 404, body: { error: 'That is not in your portal (any more).' } };
  switch (word) {
    case 'session': return ok(buildSession(mine, user, links));
    case 'home': return ok({ ...buildHome(mine, user), readAt: src.readAt });
    case 'email': return ok({ ...buildEmailResults(mine), readAt: src.readAt });
    case 'linkedin': return ok({ ...buildLinkedin(mine), readAt: src.readAt });
    case 'ai-caller': return ok({ ...buildAiCaller(mine), readAt: src.readAt });
    case 'campaigns': { const rows = buildCampaigns(mine); return ok({ campaigns: rows, groups: campaignGroups(rows), readAt: src.readAt }); }
    case 'campaign': { const d = await campaignDetail(at, mine, key); return d ? ok(d) : gone; }
    case 'calendar': return ok({ events: buildCalendar(mine), readAt: src.readAt });
    case 'pipeline': {
      // Round 2: ?view=meetings (booked meetings), ?col=<column>&offset=N (Show more), ?q= / ?due=1 (filters).
      const q = opts.query; const filter = pipeFilter(q); const now = Date.now();
      if (q?.get('view') === 'meetings') return ok({ ...buildPipelineMeetings(mine, now, filter), readAt: src.readAt });
      const col = q?.get('col') ?? '';
      if (col) {
        if (!COLS.has(col)) return { status: 404, body: { error: 'not found' } };
        const off = Math.max(0, Math.min(100_000, Number(q?.get('offset')) || 0));
        return ok({ ...pipelineColumn(filterRows(pipelineRows(mine, now), filter), col as PipeColumn, off), readAt: src.readAt });
      }
      return ok({ ...buildPipeline(mine, now, filter), readAt: src.readAt });
    }
    case 'invoice': {
      const r = await invoiceLink(mine, key, opts.xero);
      return r.url ? ok({ url: r.url }) : { status: r.status, body: { error: r.error } };
    }
    case 'lead': {
      const l = buildLead(mine, key);
      if (!l) return gone;
      // Job title, phone and company address from the lead's own EmailBison workspace (the row is this client's).
      const [conversation, more] = await Promise.all([leadConversation(at, mine, key), leadExtras(opts.bisonLead, leadWorkspace(mine, key), l.email)]);
      return ok({ ...l, title: more.title, phone: l.phone || more.phone, address: more.address, conversation, choices: { status: CALL_STATUS, deal: DEAL_TYPES, stage: LEAD_STAGES } });
    }
    case 'feedback': return ok({ ...buildFeedback(mine), readAt: src.readAt });
    case 'tasks': return ok({ tasks: buildTasks(mine), readAt: src.readAt });
    case 'documents': return ok({ documents: buildDocuments(mine), readAt: src.readAt });
    case 'our-meetings': return ok({ ...buildOurMeetings(mine), readAt: src.readAt });
    case 'billing': return ok({ items: buildBilling(mine, !!opts.xero), readAt: src.readAt });
    case 'notifications': return ok({ items: buildNotifications(mine), readAt: src.readAt });
    case 'access': return ok(await accessDetail(at, mine));
    case 'onboarding': return ok(await onboardingDetail(at, mine));
    case 'pathway': return ok(buildPathway(mine));
  }
  return { status: 404, body: { error: 'not found' } };
}
