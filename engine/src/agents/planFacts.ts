// The facts Atlas puts on a campaign card, searched for before anything is called UNKNOWN (Alex, 2026-11-30: the live
// Twenty West card said "Offer: not written on this plan" and "Proof: UNKNOWN, ask Alex for proof").
//   - Offer: the plan's own line, else the client's onboarding offer fields (Cold Traffic Offer, Front End Offer(s)),
//     else the last approved campaign's offer. Only when all are empty: what is missing and where it looked.
//   - Proof: the plan's proof when it names one; else proof from past approved copy (its claims and their sources),
//     the client's Documents in the portal (Airtable Documents + files the client uploaded in HQ), and lines with
//     results on the client's own website (the same read Scribe does). Only when all are empty: where it looked.
//   - Lead-maxing clients (a flag per client; Twenty West): their lists go as big as the market allows.
//   - List actuals: per client and per industry, the real TAM, yield and final leads, so later goals use history.
// Reads only; nothing here writes to Airtable.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { FILTER_CLIENT_FIELDS } from '../airtable/bridge.js';
import { val } from './emailsFields.js';
import { clientSiteText } from './scribe.js';
import { loadSettings } from './settings.js';
import { T as PORTAL_T, DOC } from '../hq/portalFields.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** The client's onboarding offer fields, in the order a cold campaign uses them. */
const OFFER_FIELDS = ['fldWAdvAzoPxqW0Ut', 'flde94SLnY3TDibbj'] as const; // Cold Traffic Offer, Front End Offer(s)
/** Plan states past approval 1 (Alex approved the plan, so its offer was approved too). */
const APPROVED = ['expand', 'requirements', 'approval_ladder', 'contacts_sample', 'approval_contacts', 'contacts', 'verify', 'enrich', 'enrich_prompt', 'enrich_run', 'qa', 'approval2', 'approval2_wait', 'copy_rejected', 'client_review', 'prospect_draft', 'prospect_email', 'prospect_review', 'client_approved', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching', 'live', 'done'];

const norm = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clip = (s: string, max: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length <= max ? t : `${t.slice(0, max - 1).replace(/[\s,;:.]+\S*$/, '')}…`; };

/** Is this client lead-maxing? `list` = LEAD_MAX_CLIENTS (names or Workspace record ids; default Twenty West). Pure. */
export function leadMaxClient(list: string[] | undefined, client: string | null | undefined, wsRec?: string | null): boolean {
  const names = (list ?? ['Twenty West']).map((x) => x.trim()).filter(Boolean);
  const c = norm(client ?? '');
  return names.some((n) => (/^rec[A-Za-z0-9]{14}$/.test(n) ? n === wsRec : !!c && (c === norm(n) || c.startsWith(`${norm(n)} `))));
}

export interface Found { text: string; source: string }
/** "UNKNOWN" / "ask Alex" / "none" placeholders a planner writes when it found nothing. Pure. */
export const isUnknown = (s: string | null | undefined) => !String(s ?? '').trim() || /^\s*(?:UNKNOWN|NONE FOUND|none\b|n\/a)|ask Alex for proof|not written on this plan/i.test(String(s ?? ''));

/** The offer for a card: plan → onboarding offer fields → last approved campaign's offer (null = none anywhere). */
export async function offerFor(db: Db, at: Pick<AirtableClient, 'get'>, r: { id: number; ws_rec: string; plan: { offer?: string } | null }): Promise<Found | null> {
  if (!isUnknown(r.plan?.offer)) return { text: clip(r.plan!.offer!, 220), source: 'plan' };
  const ws = await at.get(WORKSPACES, r.ws_rec, [...OFFER_FIELDS]).catch(() => null);
  for (const id of OFFER_FIELDS) {
    const v = val(ws?.fields[id]).trim();
    if (v) return { text: clip(v, 220), source: `client onboarding: ${FILTER_CLIENT_FIELDS[id]}` };
  }
  const past = (await db.query(`SELECT id, plan->>'offer' AS offer, plan->>'campaign_name' AS name FROM campaign_plans WHERE ws_rec=$1 AND id<>$2 AND state = ANY($3)
    AND coalesce(plan->>'offer','') <> '' ORDER BY updated_at DESC LIMIT 5`, [r.ws_rec, r.id, APPROVED])).rows.find((x) => !isUnknown(x.offer));
  return past ? { text: clip(past.offer, 220), source: `last approved campaign: ${clip(String(past.name ?? `plan ${past.id}`), 80)}` } : null;
}
export const OFFER_LOOKED = 'the plan, the client\'s onboarding offer fields (Cold Traffic Offer, Front End Offer(s)), past approved campaigns';

/** Claims with a real source from this client's past approved copy (newest first). */
export async function pastProof(db: Db, wsRec: string, notPlan = 0): Promise<Found[]> {
  const rows = (await db.query(`SELECT copy, plan->>'campaign_name' AS name FROM campaign_plans WHERE ws_rec=$1 AND id<>$2 AND copy IS NOT NULL AND state = ANY($3) ORDER BY updated_at DESC LIMIT 10`,
    [wsRec, notPlan, APPROVED.filter((s) => !['approval2', 'approval2_wait', 'copy_rejected'].includes(s))])).rows;
  const out: Found[] = [];
  for (const x of rows) for (const c of (x.copy?.claims ?? []) as { claim?: string; source?: string }[]) {
    if (!c?.claim || isUnknown(c.source) || !/\d/.test(c.claim)) continue;
    if (!out.some((o) => o.text === c.claim)) out.push({ text: clip(c.claim, 160), source: `past approved copy (${clip(String(x.name ?? ''), 60)}): ${clip(String(c.source), 80)}` });
  }
  return out;
}

/** Result-like lines on a page: a number with a unit of outcome (%, x, $, leads, meetings, revenue…). Pure. */
export function proofCandidates(text: string, max = 2): string[] {
  const out: string[] = [];
  for (const line of String(text ?? '').split(/\n|(?<=[.!?])\s+/)) {
    const l = line.replace(/\s+/g, ' ').trim();
    if (l.length < 12 || l.length > 220 || /^##\s/.test(l)) continue;
    if (!/(\$\s?\d|\d[\d,.]*\s?(?:%|x\b|k\b|m\b|million|billion|leads?|meetings?|calls?|clients?|customers?|sales|revenue|roi|views|clicks|enrollments?|installs?|appointments?|deals?|pipeline))/i.test(l)) continue;
    if (/cookie|privacy|copyright|©|all rights reserved|\bcall us\b|phone|fax/i.test(l)) continue;
    if (!out.includes(l)) out.push(l);
    if (out.length >= max) break;
  }
  return out;
}

export interface ProofPick { found: Found | null; looked: string[] }
/**
 * The proof for a card when the plan has none: past approved copy, the client's portal Documents (titles and notes
 * with a result in them), then the client's website (result-like lines). `looked` names every place searched, in
 * Alex's words, for the "none found" line. `fetchImpl` is for tests.
 */
export async function proofFor(db: Db, at: Pick<AirtableClient, 'list'>, r: { id: number; ws_rec: string }, o: { fetchImpl?: typeof fetch; site?: boolean } = {}): Promise<ProofPick> {
  const looked: string[] = [];
  const past = await pastProof(db, r.ws_rec, r.id);
  looked.push(`past approved copy (${past.length ? 'found' : 'none'})`);
  if (past[0]) return { found: past[0], looked };
  // Portal Documents (Airtable, the old Softr portal files) + what the client uploaded in HQ.
  const docs = await at.list(PORTAL_T.documents, `AND({Workspace IDs}!='',NOT({Internal?}))`, [DOC.title, DOC.description, DOC.client, DOC.internal], 3000).catch(() => []);
  const mine = docs.filter((d) => JSON.stringify(d.fields[DOC.client] ?? '').includes(r.ws_rec) && d.fields[DOC.internal] !== true);
  const uploaded = Number((await db.query(`SELECT count(*)::int AS n FROM hq_client_docs WHERE client_rec=$1`, [r.ws_rec]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n ?? 0);
  looked.push(`portal documents (${mine.length + uploaded})`);
  for (const d of mine) {
    const c = proofCandidates(`${val(d.fields[DOC.title])}. ${val(d.fields[DOC.description])}`, 1)[0];
    if (c) return { found: { text: clip(c, 160), source: `portal document: ${clip(val(d.fields[DOC.title]) || 'untitled', 60)}` }, looked };
  }
  const url = (await loadSettings(at, r.ws_rec)).companyUrl;
  if (!url) { looked.push('website (none on file)'); return { found: null, looked }; }
  if (o.site === false) { looked.push(`website (${url}, not read here)`); return { found: null, looked }; }
  const site = await clientSiteText(url, o.fetchImpl);
  const c = proofCandidates(site, 1)[0];
  looked.push(`website (${url}${site ? '' : ', could not be read'})`);
  return c ? { found: { text: clip(c, 160), source: `client website: ${url}` }, looked } : { found: null, looked };
}

// ---------- List actuals (per client and per industry; Alex 2026-11-30: let later plans use real history) ----------
export interface ListActual { plan_id: number; ws_rec: string; client: string; market: string; audience: string; tam: number | null; companies: number | null; usable: number | null; leads: number; goal: number | null; lead_max: boolean }
/** Save (or update) one plan's real list numbers. */
export async function recordListActuals(db: Db, a: ListActual): Promise<void> {
  await db.query(`INSERT INTO list_actuals (plan_id, ws_rec, client, market, audience, tam, companies, usable, leads, goal, lead_max) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (plan_id) DO UPDATE SET market=EXCLUDED.market, audience=EXCLUDED.audience, tam=EXCLUDED.tam, companies=EXCLUDED.companies, usable=EXCLUDED.usable, leads=EXCLUDED.leads, goal=EXCLUDED.goal, lead_max=EXCLUDED.lead_max, recorded_at=now()`,
  [a.plan_id, a.ws_rec, a.client, a.market, a.audience, a.tam, a.companies, a.usable, a.leads, a.goal, a.lead_max]);
}
const n0 = (x: number) => Math.round(x).toLocaleString('en-US');
/** One plain line per past list: "Acme · US roofing: TAM ~8,200, 1,240 usable → 2,310 final leads (1.9 per company), goal 2,000". Pure. */
export function actualLine(a: Pick<ListActual, 'client' | 'market' | 'tam' | 'usable' | 'leads' | 'goal' | 'lead_max'>): string {
  const per = a.usable ? Math.round((a.leads / a.usable) * 100) / 100 : null;
  return `${a.client} · ${a.market || 'UNKNOWN market'}: TAM ${a.tam ? `~${n0(a.tam)}` : 'UNKNOWN'}, ${a.usable != null ? `${n0(a.usable)} usable → ` : ''}${n0(a.leads)} final leads${per !== null ? ` (${per} per company)` : ''}, goal ${a.lead_max ? 'as many as possible' : a.goal ? n0(a.goal) : 'UNKNOWN'}`;
}
/** The client's own past lists, then other clients' lists in the same audience (most recent first), for the planner. */
export async function listHistory(db: Db, wsRec: string, audience: string, limit = 12): Promise<{ client: string[]; industry: string[] }> {
  const own = (await db.query(`SELECT * FROM list_actuals WHERE ws_rec=$1 ORDER BY recorded_at DESC LIMIT $2`, [wsRec, limit])).rows as ListActual[];
  const same = (await db.query(`SELECT * FROM list_actuals WHERE ws_rec<>$1 AND audience=$2 ORDER BY recorded_at DESC LIMIT $3`, [wsRec, audience, limit])).rows as ListActual[];
  return { client: own.map(actualLine), industry: same.map(actualLine) };
}

// ---------- The 2-week math (Alex 2026-11-30, RULES.md "Campaign list goals") ----------
const CAMPAIGNS_T = 'tblAVAA6uBPaMj28P';
const CAMP = { client: 'fldl5bZ644djPsBmN', status: 'fldZABZwE9SmnwMv3', progress: 'fldGM1f8fNNu6ODo2' } as const;
const ACCOUNTS_T = 'tblMSOBJ0wMgxSg4l';
const ACC = { client: 'flduDcGap2GSsqUia', status: 'fldzPjNciWil86nkI', emailStatus: 'fldvyAN2hm6gmfG86', dailyLimit: 'fldBP1gljUUM44JMk' } as const;
/** Cold emails a day per inbox when no daily limit is set (Alex's GMG example: 15/day). */
export const DEFAULT_PER_DAY = 15;
const recIds = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : String((v as { id?: string })?.id ?? ''))).filter(Boolean) : []);
/**
 * The client's sending for the 2-week list math: its connected, non-resting inboxes and their daily limits, and the
 * campaigns sharing them (its Active campaigns under 60% sent, which keep sending, plus this one; one past 60% is being
 * replaced by it). `steps` = the sequence's emails (3 until the copy is written). null = could not be read.
 *
 * Alex 2026-12-02 ("inboxes UNKNOWN should essentially never happen, just do the math"): an inbox with a daily limit of 0
 * sends nothing and is not counted (an empty limit = 15/day); the campaigns read failing never loses the inboxes (it
 * counts as no other running campaign); and when the client's Email Accounts records give no inbox, `o.bison` (the
 * EmailBison sender inboxes of the client's workspace, by its Workspace ID) is read instead at 15/day each.
 */
export async function sendCapacity(at: Pick<AirtableClient, 'list'>, wsRec: string, steps = 3, o: { bison?: (teamId: number) => Promise<{ status: string }[]> } = {}): Promise<{ campaigns: number; inboxes: number; perDay: number; steps: number; source?: string } | null> {
  try {
    const acc = await at.list(ACCOUNTS_T, `AND(OR({Status}='Healthy',{Status}='',LOWER({Status})='at risk'),LOWER({email_status})='connected')`, [ACC.client, ACC.status, ACC.emailStatus, ACC.dailyLimit], 5000);
    const camps = await at.list(CAMPAIGNS_T, `{Campaign Status}='Active'`, [CAMP.client, CAMP.status, CAMP.progress], 2000).catch(() => []);
    const prog = (x: unknown) => { const p = Number(val(x)); return !Number.isFinite(p) ? 0 : p > 1 ? p / 100 : p; };
    const running = camps.filter((r) => recIds(r.fields[CAMP.client]).includes(wsRec) && prog(r.fields[CAMP.progress]) < 0.6).length;
    // Each inbox's daily limit: empty = the default 15; 0 = not sending (not counted).
    const limits = acc.filter((r) => recIds(r.fields[ACC.client]).includes(wsRec))
      .map((r) => { const t = val(r.fields[ACC.dailyLimit]).trim(); const n = Number(t); return t === '' || !Number.isFinite(n) ? DEFAULT_PER_DAY : n; })
      .filter((x) => x > 0);
    if (limits.length) {
      const perDay = Math.round((limits.reduce((a, b) => a + b, 0) / limits.length) * 10) / 10;
      return { campaigns: running + 1, inboxes: limits.length, perDay, steps: Math.max(1, steps), source: 'email accounts' };
    }
    if (!o.bison) return null;
    const team = Number(val((await at.list(WORKSPACES, `RECORD_ID()='${wsRec}'`, ['ID'], 1, { byName: true }).catch(() => []))[0]?.fields.ID));
    if (!(team > 0)) return null;
    const senders = (await o.bison(team).catch(() => [])).filter((s) => /connected|active/i.test(s.status) && !/disconnect|inactive/i.test(s.status));
    return senders.length ? { campaigns: running + 1, inboxes: senders.length, perDay: DEFAULT_PER_DAY, steps: Math.max(1, steps), source: 'EmailBison sender inboxes' } : null;
  } catch { return null; }
}
