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
import { BUSINESS_DAYS, WEEKEND_DAYS, type SendCapacity } from '../leadlist/ladder.js';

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
// 2026-12-02 (Alex, RULES.md "List goal = THIS campaign's inbox share, business days only"): the goal counts only the
// inboxes THIS campaign gets and 10 business days (14 only when the campaign sends on weekends). Live cards said
// "Goal 5,100 = … (218 inboxes x 15/day x 14 days ÷ 3 steps)" for a Dulcy test campaign that should get 50-100.
// How many inboxes a campaign gets is Atlas's call, like a person would make it (the plan's inboxes_for_campaign and
// its one-line reason; never a hard-coded number per client); without one, an even split.
const CAMPAIGNS_T = 'tblAVAA6uBPaMj28P';
const CAMP = { name: 'fldSsb4QjS9UyvKhj', client: 'fldl5bZ644djPsBmN', status: 'fldZABZwE9SmnwMv3', progress: 'fldGM1f8fNNu6ODo2', runSat: 'fld9ybdYVtipVAQ7g', runSun: 'fldhasNVsPOKuTQSC' } as const;
const ACCOUNTS_T = 'tblMSOBJ0wMgxSg4l';
const ACC = { client: 'flduDcGap2GSsqUia', status: 'fldzPjNciWil86nkI', emailStatus: 'fldvyAN2hm6gmfG86', dailyLimit: 'fldBP1gljUUM44JMk' } as const;
/** Cold emails a day per inbox when no daily limit is set (Alex's GMG example: 15/day). */
export const DEFAULT_PER_DAY = 15;
const recIds = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : String((v as { id?: string })?.id ?? ''))).filter(Boolean) : []);
const n0s = (x: number) => Math.round(x).toLocaleString('en-US');

/**
 * Inboxes for THIS campaign, with the reason in plain words. `asked` = Atlas's number for this campaign (the plan's
 * inboxes_for_campaign) with its reason; never more than the client's healthy inboxes. No number from Atlas = an even
 * split across the client's other running campaigns and this one. Pure.
 */
export function inboxShare(o: { inboxes: number; running: number; asked?: number | null; askedWhy?: string | null }): { share: number; why: string } {
  const all = Math.max(0, Math.floor(o.inboxes)); const running = Math.max(0, Math.floor(o.running));
  if (!all) return { share: 0, why: 'no sending inboxes' };
  const asked = Math.floor(Number(o.asked) || 0);
  const why = String(o.askedWhy ?? '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  if (asked > 0) {
    const share = Math.min(asked, all);
    return { share, why: `Atlas: ${why || `${n0s(asked)} inboxes for this campaign`}${asked > all ? ` (capped at the ${n0s(all)} healthy inboxes the client has)` : ''}` };
  }
  const k = running + 1;
  return { share: Math.max(1, Math.floor(all / k)), why: k === 1 ? `the client's only running campaign: all ${n0s(all)} inboxes` : `an even split: ${n0s(all)} inboxes ÷ ${k} campaigns (this one and ${running} running; Atlas gave no number)` };
}
/** The same sizing with Atlas's number for this campaign (the plan is written after the sending is read). Pure. */
export function withPlanShare(c: SendCapacity | null, plan: { inboxes_for_campaign?: number | null; inboxes_why?: string | null } | null | undefined): SendCapacity | null {
  if (!c) return c;
  const s = inboxShare({ inboxes: c.inboxes, running: c.running ?? Math.max(0, c.campaigns - 1), asked: plan?.inboxes_for_campaign, askedWhy: plan?.inboxes_why });
  return { ...c, share: s.share, shareWhy: s.why };
}
/** Sizing in today's format (this campaign's share and its days), else null: sizing saved before 2026-12-02 is read again. Pure. */
export const freshSizing = (s: SendCapacity | null | undefined): SendCapacity | null => (s && s.share != null && s.days != null ? s : null);
/** How many inboxes the build picks: the list's cap (inboxTarget) and this campaign's share, whichever is smaller (0 = no cap). Pure. */
export function inboxPick(listCap: number, share: number | null | undefined): number {
  const s = share && share > 0 ? share : 0;
  if (listCap > 0 && s > 0) return Math.min(listCap, s);
  return listCap > 0 ? listCap : s;
}

export interface SendOptions {
  bison?: (teamId: number) => Promise<{ status: string }[]>;
  /** This campaign's record (its own sending days; it is never counted as one of the other running campaigns). */
  campaignRec?: string | null;
  /** Atlas's inboxes for this campaign (the plan's inboxes_for_campaign) and its reason. */
  asked?: number | null; askedWhy?: string | null;
  /** Sends on weekends (else read from the campaign record's Run on Saturday / Sunday; default weekdays only). */
  weekends?: boolean;
}
/**
 * The client's sending for the 2-week list math: its connected, non-resting inboxes and their daily limits, and the
 * campaigns sharing them (its Active campaigns under 60% sent, which keep sending, plus this one; one past 60% is being
 * replaced by it). `steps` = the sequence's emails (3 until the copy is written). null = could not be read.
 *
 * Alex 2026-12-02 ("inboxes UNKNOWN should essentially never happen, just do the math"): an inbox with a daily limit of 0
 * sends nothing and is not counted (an empty limit = 15/day); the campaigns read failing never loses the inboxes (it
 * counts as no other running campaign); and when the client's Email Accounts records give no inbox, `o.bison` (the
 * EmailBison sender inboxes of the client's workspace, by its Workspace ID) is read instead at 15/day each.
 * Then (same day): `share` = the inboxes THIS campaign gets (inboxShare: Atlas's number, else an even split),
 * `runningNames` = the other campaigns (for Atlas), `days` = 10 business days, 14 when the campaign sends on weekends.
 */
export async function sendCapacity(at: Pick<AirtableClient, 'list'>, wsRec: string, steps = 3, o: SendOptions = {}): Promise<SendCapacity | null> {
  try {
    const acc = await at.list(ACCOUNTS_T, `AND(OR({Status}='Healthy',{Status}='',LOWER({Status})='at risk'),LOWER({email_status})='connected')`, [ACC.client, ACC.status, ACC.emailStatus, ACC.dailyLimit], 5000);
    const camps = await at.list(CAMPAIGNS_T, `{Campaign Status}='Active'`, [CAMP.name, CAMP.client, CAMP.status, CAMP.progress], 2000).catch(() => []);
    const prog = (x: unknown) => { const p = Number(val(x)); return !Number.isFinite(p) ? 0 : p > 1 ? p / 100 : p; };
    const others = camps.filter((r) => recIds(r.fields[CAMP.client]).includes(wsRec) && prog(r.fields[CAMP.progress]) < 0.6 && r.id !== o.campaignRec);
    let weekends = o.weekends;
    if (weekends === undefined && o.campaignRec) {
      const c = (await at.list(CAMPAIGNS_T, `RECORD_ID()='${o.campaignRec}'`, [CAMP.runSat, CAMP.runSun], 1).catch(() => []))[0]?.fields ?? {};
      weekends = c[CAMP.runSat] === true || c[CAMP.runSun] === true;
    }
    const done = (inboxes: number, perDay: number, source: string): SendCapacity => {
      const s = inboxShare({ inboxes, running: others.length, asked: o.asked, askedWhy: o.askedWhy });
      return { campaigns: others.length + 1, inboxes, perDay, steps: Math.max(1, steps), source, share: s.share, shareWhy: s.why, days: weekends ? WEEKEND_DAYS : BUSINESS_DAYS, weekends: !!weekends,
        running: others.length, runningNames: others.map((r) => val(r.fields[CAMP.name])).filter(Boolean).slice(0, 12) };
    };
    // Each inbox's daily limit: empty = the default 15; 0 = not sending (not counted).
    const limits = acc.filter((r) => recIds(r.fields[ACC.client]).includes(wsRec))
      .map((r) => { const t = val(r.fields[ACC.dailyLimit]).trim(); const n = Number(t); return t === '' || !Number.isFinite(n) ? DEFAULT_PER_DAY : n; })
      .filter((x) => x > 0);
    if (limits.length) return done(limits.length, Math.round((limits.reduce((a, b) => a + b, 0) / limits.length) * 10) / 10, 'email accounts');
    if (!o.bison) return null;
    const team = Number(val((await at.list(WORKSPACES, `RECORD_ID()='${wsRec}'`, ['ID'], 1, { byName: true }).catch(() => []))[0]?.fields.ID));
    if (!(team > 0)) return null;
    const senders = (await o.bison(team).catch(() => [])).filter((s) => /connected|active/i.test(s.status) && !/disconnect|inactive/i.test(s.status));
    return senders.length ? done(senders.length, DEFAULT_PER_DAY, 'EmailBison sender inboxes') : null;
  } catch { return null; }
}

// Proof comes from the FULL sent email (Alex, 2026-12-04: "They're not cut off mid-sentence… look on the source… where
// you could see the full email"). Atlas used to see past copy only as quotes inside prospect replies, which are cut at
// 300 characters, so a proof line like eufy's "generated mil…" looked cut off. Now the planner gets each past campaign's
// sequence steps (subject + whole body) from EmailBison, and is told a reply's quote is never a proof source.
interface SentStep { id?: number; order?: number; email_subject?: string; email_body?: string; variant?: boolean; variant_from_step_id?: number | null }
/** Email HTML → plain text, whole (no cut mid-sentence). Pure. */
export function plainBody(html: string): string {
  return String(html ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/?\s*(p|div|li)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}
/** One past campaign's sent copy: every step and variant, in order, with the whole body. Pure. */
export function sentCopyBlock(name: string, steps: SentStep[], maxChars = 5000): string {
  const ordered = [...steps].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0) || Number(Boolean(a.variant)) - Number(Boolean(b.variant)));
  const parts: string[] = [];
  let used = 0;
  for (const s of ordered) {
    const body = plainBody(s.email_body ?? '');
    if (!body) continue;
    const part = `Step ${s.order ?? '?'}${s.variant ? ' (variant)' : ''}${s.email_subject ? `, subject "${String(s.email_subject).trim()}"` : ''}:\n${body}`;
    if (used + part.length > maxChars && parts.length) { parts.push(`(${ordered.length - parts.length} more step(s) not shown)`); break; }
    parts.push(part); used += part.length;
  }
  return parts.length ? `## ${name}\n${parts.join('\n\n')}` : '';
}
/** The client's sent campaigns in EmailBison (newest first, up to `max`), with their full copy. Direct/Generic pairs
 * share copy, so a block identical to one already taken is skipped. Never throws (empty on any error). */
export async function pastSentCopy(bison: { listCampaigns(): Promise<any[]>; getSteps(id: number): Promise<SentStep[]> }, max = 15, maxChars = 60_000): Promise<string> {
  try {
    const sent = (c: any) => Number(c?.emails_sent ?? c?.total_sent ?? c?.sent ?? NaN);
    const camps = (await bison.listCampaigns())
      .filter((c) => Number(c?.id) > 0 && !/draft/i.test(String(c?.status ?? '')) && !(sent(c) === 0))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, max);
    const out: string[] = []; const seen = new Set<string>(); let used = 0;
    for (const c of camps) {
      const block = sentCopyBlock(String(c.name ?? `campaign ${c.id}`), await bison.getSteps(Number(c.id)).catch(() => []));
      const key = block.replace(/^## .*\n/, '').replace(/\s+/g, ' ').trim();
      if (!block || seen.has(key)) continue;
      if (used + block.length > maxChars) break;
      seen.add(key); out.push(block); used += block.length;
    }
    return out.join('\n\n');
  } catch { return ''; }
}

const normQ = (t: string) => t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').toLowerCase();
/** Spintax rendered with option k of every {a|b|c} group (the last option when a group has fewer); stray braces dropped. */
export function renderSpin(t: string, k = 0): string {
  let out = t.replace(/\\_/g, '_');
  for (let i = 0; i < 5 && /\{[^{}]*\|[^{}]*\}/.test(out); i++) out = out.replace(/\{([^{}]*\|[^{}]*)\}/g, (_m, g: string) => { const o = g.split('|'); return o[Math.min(k, o.length - 1)]; });
  return out.replace(/(^|[^{])\{([A-Z_]+)\}/g, '$1\u0000$2\u0001').replace(/[{}]/g, '').replace(/\u0000/g, '{').replace(/\u0001/g, '}');
}
/**
 * A quote cut off with "…" / "..." (taken from a reply, Alex 2026-12-04) is finished from the full sent copy: the whole
 * sentence that starts with the same words. The sent copy is spintax, so it is searched in each rendered variant
 * (Alex 2026-12-04: "the campaign generated mil…" sits after a {…|…} group in the step). A quote that still carries raw
 * spintax is rendered. Quotes not found in the sent copy are left as they are. Pure.
 */
/** True when the text quotes a whole proof line: a quoted sentence of 20+ characters that is not cut short with "…". */
export function hasFullQuote(text: string): boolean {
  return [...String(text ?? '').matchAll(/["“]([^"”]{20,600})["”]/g)].some((m) => !/(?:…|\.\.\.)\s*$/.test(m[1].trim()));
}

/** Drops each sentence that still calls a proof line "cut off" (used once the proof itself is the full line, Alex 2026-12-04). */
export function dropCutNotes(text: string): string {
  const parts = String(text ?? '').split(/(?<=[.!?])\s+/);
  const kept = parts.filter((x) => !/\bcut[ -]off\b/i.test(x));
  return kept.length === parts.length ? text : kept.join(' ').trim();
}

export function completeCutQuotes(text: string, sentCopy: string): { text: string; completed: number } {
  if (!text || !sentCopy) return { text, completed: 0 };
  const maxOpts = Math.min(6, Math.max(1, ...[...sentCopy.matchAll(/\{([^{}]*\|[^{}]*)\}/g)].map((m) => m[1].split('|').length)));
  const flats = Array.from({ length: maxOpts }, (_v, k) => renderSpin(sentCopy, k).replace(/\s+/g, ' '));
  const lows = flats.map(normQ);
  let completed = 0;
  let out = text.replace(/(["“'])([^"”]{12,400}?)(?:\[[^\]]{0,6}\])?\s*(?:…|\.\.\.)\1?["”]?/g, (whole, _q: string, frag: string) => {
    const prefix = renderSpin(frag).replace(/\s+\S{0,12}$/, '').trim(); // drop the partial last word
    if (prefix.length < 12) return whole;
    for (let v = 0; v < flats.length; v++) {
      const at = lows[v].indexOf(normQ(prefix));
      if (at < 0) continue;
      const rest = flats[v].slice(at);
      const end = rest.search(/[.!?](?=\s|$)/);
      const sentence = (end > 0 ? rest.slice(0, end + 1) : rest.slice(0, 400)).trim();
      if (sentence.length <= prefix.length) return whole;
      completed++;
      return `"${sentence}"`;
    }
    return whole;
  });
  // A whole quote that still has spintax or stray braces in it (the Castore line) reads as one clean version.
  out = out.replace(/"([^"]{12,600})"/g, (whole, q: string) => (/[{}]/.test(q.replace(/\{[A-Z_]+\}/g, '')) ? `"${renderSpin(q).replace(/\s+/g, ' ').trim()}"` : whole));
  return { text: out, completed };
}
