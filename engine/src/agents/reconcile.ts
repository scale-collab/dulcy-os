// inbox.reconcile (Echo, Alex 2026-11-28: "we don't lose any conversations"). Every reply a prospect sends
// lands in EmailBison; the n8n "[INBOX MANAGER] Receive Replies from EmailBison" workflow writes it to the
// Airtable Emails table (one row per conversation: workspace + lead + campaign). When that webhook or run is
// lost, Echo and HQ Inbox never see the reply. This job lists each workspace's recent replies from EmailBison
// (each with its own key, EMAILBISON_KEY_WS<ID> or Airtable's "EmailBison API"; a workspace with no own key is skipped and
// counted, never switched to (Alex 2026-12-01); last 7 days, bounded pages, paced) and checks each conversation has its Emails row:
//   • captured  the row exists and holds this reply (same reply id, or updated after it arrived);
//   • missing   no row: created the way the n8n intake creates it (same fields), so Echo and the Inbox treat
//               it normally. Interested (EmailBison's own flag) → Lead Status Interested + Pipeline New
//               Interested; a stop request → Not Interested; otherwise no status (n8n's "Not Sure" path).
//               Automatic replies (out of office) and bulk mail (newsletters) are not created: n8n files
//               those itself or drops them as spam on purpose; they are counted as skipped;
//   • behind    the row exists but the newest reply never reached it: Latest Reply, reply id and "Last Email
//               Sent By Prospect" are written, as n8n's own "Update record" does;
//   • untracked no campaign (an EmailBison untracked reply: someone outside the campaign wrote to a known client;
//               Alex 2026-11-28): the existing filter first (automatic replies, bulk mail, then the n8n untracked
//               intake's own classifier: spam / promotions / cold emails are dropped), then the row is written the way
//               that intake writes it (Campaign Name "Untracked Reply"), so HQ Inbox shows it under New replies;
//   • unmatched the workspace is not in Workspace IDs (no client: Unsorted), or its campaign is not in Airtable:
//               nothing is written, the reply is listed in HQ for a person.
// Writes go only to our own Airtable Emails table, never to EmailBison, Slack or a prospect. Dry run (report
// only) unless 'inbox.reconcile' is in LIVE_STAGES. Every write is claimed in Postgres first
// (inbox_reconcile_items), so two runs never create the same row twice.
import type { Db } from '../db/pool.js';
import type { Stage } from '../stages/index.js';
import type { AirtableClient } from '../providers/airtable.js';
import { createAirtableClient } from '../providers/airtable.js';
import { bisonForTeam, createBisonClient, loadOwnKey, skippedNoKeyLine } from '../providers/emailbison.js';
import { createClaude } from '../providers/claude.js';
import { PermanentError, RetryableError } from '../errors.js';
import { EMAILS, EF, val } from './emailsFields.js';
import { CAMPAIGN_FIELDS } from '../campaign/campaignFields.js';
import { CAMPAIGNS_TABLE } from '../airtable/campaignLookup.js';
import { logActivity } from '../activity.js';
import { createHash } from 'node:crypto';
import { UNTRACKED_FILTER_PROMPT, UntrackedSchema, untrackedInput, untrackedStatus, type UntrackedCategory } from './untrackedFilter.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** Emails fields the n8n intake writes that Echo's own list (EF) does not name. Checked in airtable/SCHEMA.md 2026-11-28. */
export const XE = {
  leadId: 'fldv66oGZQQ9Qscmb', campaignId: 'fldv0o5rhmd7jXDrt', emailStatsId: 'flds1ZqBq2ZW6dVBr', inboxEmail: 'fldxUxP1jBXt3u7dl',
  esp: 'fldBNI5MPeDfMELjd', campaignLink: 'fldo7dscqE4vDjOpJ', clients: 'fldtPAlC0MDPHTWcl',
} as const;
const CAMPAIGN_IDS = [CAMPAIGN_FIELDS.ID, CAMPAIGN_FIELDS['EmailBison Direct Campaign ID'], CAMPAIGN_FIELDS['EmailBison Generic Campaign ID']];
const CAMPAIGN_NAME = CAMPAIGN_FIELDS.Name;
const CAMPAIGN_CLIENT = CAMPAIGN_FIELDS.Client;

export interface ReconcileOpts {
  live: boolean;
  /** Only this workspace (an EmailBison reply webhook names it); 0 = every workspace the key reaches. */
  onlyTeamId?: number;
  days?: number;
  maxPages?: number;
  /** Replies younger than this are left to the n8n intake (it may still be working on them). */
  graceMin?: number;
  /** At most this many rows created (and this many updated) per run; the rest next run. */
  maxWrites?: number;
  /** Pause between EmailBison page reads. */
  paceMs?: number;
  /** Wait after a 429 before the one retry of that page. */
  backoffMs?: number;
  jobId?: number | string;
}
export interface ReconcileDeps {
  at: Pick<AirtableClient, 'list' | 'create' | 'update'>;
  workspaces: () => Promise<{ id: number; name: string }[]>;
  bison: (teamId: number) => { repliesPage(page: number, folder?: string): Promise<{ rows: any[]; last: boolean }> };
  /** Does this workspace have its own key (env or Airtable)? Those without are skipped, never switched to. Missing = all do. */
  hasOwnKey?: (teamId: number) => Promise<boolean>;
  /** The untracked-reply filter (the n8n untracked intake's classifier, untrackedFilter.ts). Missing = untracked replies are only listed. */
  classify?: (r: any, teamId: number) => Promise<UntrackedCategory>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}
export interface Unmatched { teamId: number; workspace: string; replyId: number; from: string; company: string; campaignId: number | null; at: string; why: string; link: string }
export interface ReconcileResult {
  live: boolean; workspaces: number; checked: number; conversations: number; captured: number;
  missing: number; created: number; behind: number; updated: number; unmatched: number; skipped: number; noKeySkipped: number; tooNew: number; capped: number;
  failed: string[]; unmatchedList: Unmatched[]; createdIds: string[]; message: string;
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v)).trim();
const num = (v: unknown) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
export const maskEmail = (e: string) => str(e).toLowerCase().replace(/^(.)[^@]*@/, '$1***@');
const STOP = /\b(unsubscribe|remove me|take me off|stop emailing|do not contact|not interested)\b/i;
/** The same bounce checks as the n8n intake's "If Reply Bounced" (those never get an Emails row). Pure. */
export function isBounce(r: any): boolean {
  const subject = str(r?.subject ?? r?.email_subject), from = str(r?.from_name);
  return str(r?.type).toLowerCase() === 'bounced' || /Delivery Status Notification|Email Delivery|couldn't be delivered|Undeliverable|Mail delivery failed/i.test(subject)
    || /Mail Delivery|MAILER-DAEMON|postmaster/i.test(from) || /^(mailer-daemon|postmaster)@/i.test(str(r?.from_email_address)) || str(r?.from_email_address).toLowerCase() === 'shield@mixmax.com';
}
/** Newsletters and other bulk mail (n8n quarantines those as spam on purpose; never recreated). Pure. */
export function looksBulk(r: any): boolean {
  const body = `${str(r?.text_body)}\n${str(r?.html_body)}`;
  const headers = typeof r?.headers === 'string' ? r.headers : JSON.stringify(r?.headers ?? '');
  return /list-unsubscribe/i.test(headers)
    || /you (?:are|'re) receiving this (?:e-?mail|message) because|you (?:subscribed|signed up) to (?:our|this) (?:newsletter|mailing list)|manage (?:your )?(?:email )?preferences|view (?:this email )?in (?:your )?browser/i.test(body)
    || /list-manage\.com|kmail-lists\.com|hs-email-subscriptions|mailerlite\.com\/[^\s"']*unsubscribe/i.test(body);
}
/** Plain text of a reply (text body, else the HTML without tags). Pure. */
export function replyText(r: any): string {
  const t = str(r?.text_body);
  if (t) return t.slice(0, 20_000);
  return str(r?.html_body).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|tr|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, 20_000);
}

/**
 * The Emails row for a reply the n8n intake never wrote: the same fields its "Create a record" nodes write
 * (Interested / Not Interested / no status), so Echo's waiting list and HQ Inbox read it like any other. Pure.
 */
export function emailsRowFor(r: any, ws: { teamId: number; wsRec: string }, campaign: { rec: string; name: string }): Record<string, unknown> {
  const interested = r?.interested === true || r?.interested === 1;
  const text = replyText(r);
  const status = interested ? 'Interested' : STOP.test(text.split(/\nOn\s[^\n]+wrote:/)[0]) ? 'Not Interested' : '';
  const phone = (Array.isArray(r?.lead?.custom_variables) ? r.lead.custom_variables : []).find((v: any) => str(v?.name).toLowerCase() === 'phone')?.value;
  return {
    [EF.leadEmail]: str(r?.from_email_address).toLowerCase(), [EF.leadName]: str(r?.from_name) || [str(r?.lead?.first_name), str(r?.lead?.last_name)].filter(Boolean).join(' '),
    [EF.subject]: str(r?.subject ?? r?.email_subject), [EF.latestReply]: text,
    ...(status ? { [EF.leadStatus]: status } : {}), ...(interested ? { [EF.stage]: 'New Interested' } : {}),
    [EF.lastSent]: 'Last Email Sent By Prospect', [XE.inboxEmail]: str(r?.primary_to_email_address).toLowerCase(), [EF.campaign]: campaign.name,
    [EF.replyUuid]: str(r?.uuid), [XE.campaignId]: String(num(r?.campaign_id)), [XE.leadId]: num(r?.lead_id ?? r?.lead?.id), [XE.emailStatsId]: String(num(r?.sender_email_id) || ''),
    [EF.replyId]: String(num(r?.id)), [XE.esp]: 'Bison', [EF.workspace]: String(ws.teamId), [EF.company]: str(r?.lead?.company),
    ...(phone ? { [EF.phone]: str(phone) } : {}), [XE.campaignLink]: [campaign.rec], [XE.clients]: [ws.wsRec],
  };
}

/** The campaign name the n8n untracked intake gives every untracked reply (the HQ Inbox puts them in New replies). */
export const UNTRACKED_CAMPAIGN = 'Untracked Reply';
/**
 * The Emails row for an untracked reply the n8n untracked intake never wrote: the same fields its "Create Lead +
 * Response" nodes write (Campaign Name "Untracked Reply", the client, the reply ids, Lead Status from the filter).
 * Spam is never written (the filter drops it, as n8n does). Pure.
 */
export function untrackedRowFor(r: any, ws: { teamId: number; wsRec: string }, category: UntrackedCategory): Record<string, unknown> {
  const text = replyText(r);
  const status = untrackedStatus(category);
  return {
    [EF.leadEmail]: str(r?.from_email_address).toLowerCase(), [EF.leadName]: str(r?.from_name), [EF.subject]: str(r?.subject ?? r?.email_subject),
    [EF.latestReply]: text, [EF.history]: text, ...(status ? { [EF.leadStatus]: status } : {}), ...(category === 'Interested' ? { [EF.stage]: 'New Interested' } : {}),
    [EF.lastSent]: 'Last Email Sent By Prospect', [XE.inboxEmail]: str(r?.primary_to_email_address).toLowerCase(), [EF.campaign]: UNTRACKED_CAMPAIGN,
    [EF.replyUuid]: str(r?.uuid), [XE.emailStatsId]: String(num(r?.sender_email_id) || ''), [EF.replyId]: String(num(r?.id)), [XE.esp]: 'Bison',
    [EF.workspace]: String(ws.teamId), ...(str(r?.lead?.company) ? { [EF.company]: str(r.lead.company) } : {}), [XE.clients]: [ws.wsRec],
  };
}
/** Untracked conversations are keyed by the sender (hashed: no email in the engine database). Pure. */
export const untrackedKey = (teamId: number, email: string) => `${teamId}:u:${createHash('sha256').update(str(email).toLowerCase()).digest('hex').slice(0, 20)}`;
const quoteF = (s: string) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const ago = (now: number, d: string) => now - Date.parse(d);
const isRateLimit = (e: unknown) => e instanceof RetryableError && /429|rate limit/i.test(String((e as Error).message));

/** The workspace's replies of the last `days` days, newest first, at most maxPages pages (paced; one retry after a 429). */
async function recentReplies(deps: ReconcileDeps, teamId: number, o: Required<Pick<ReconcileOpts, 'days' | 'maxPages' | 'paceMs' | 'backoffMs'>>, now: number): Promise<{ rows: any[]; capped: boolean }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const bison = deps.bison(teamId);
  const out: any[] = [];
  const since = now - o.days * 86_400_000;
  for (let page = 1; page <= o.maxPages; page++) {
    if (page > 1 && o.paceMs) await sleep(o.paceMs);
    let r: { rows: any[]; last: boolean };
    try { r = await bison.repliesPage(page, 'inbox'); } catch (e) {
      if (!isRateLimit(e)) throw e;
      await sleep(o.backoffMs);
      r = await bison.repliesPage(page, 'inbox'); // a second 429 fails this workspace (the next run tries again)
    }
    const fresh = r.rows.filter((x) => Date.parse(str(x?.date_received ?? x?.created_at)) >= since);
    out.push(...fresh);
    // Newest first: a page that reaches past the window is the last one we need.
    if (r.last || fresh.length < r.rows.length || !r.rows.length) return { rows: out, capped: false };
  }
  return { rows: out, capped: true };
}

/**
 * Claim one write before it is made, so two runs (a webhook run and the hourly sweep) never write the same
 * conversation twice: refused while another run is writing it (10 minutes), when this very reply was already
 * written, and for a create when this conversation already got its row from us.
 */
async function claim(db: Db, key: string, kind: 'create' | 'update', replyId: number, item: Record<string, unknown>): Promise<boolean> {
  const r = await db.query(`INSERT INTO inbox_reconcile_items AS i (conv_key, team_id, reply_id, status, workspace, from_name, from_masked, company, campaign_id, reply_at, why)
      VALUES ($1,$2,$3,'writing',$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (conv_key) DO UPDATE SET status='writing', reply_id=EXCLUDED.reply_id, reply_at=EXCLUDED.reply_at, why=EXCLUDED.why, updated_at=now()
      WHERE NOT (i.status = 'writing' AND i.updated_at > now() - interval '10 minutes')
        AND NOT (i.status IN ('created','updated') AND i.reply_id = EXCLUDED.reply_id)
        AND NOT (i.status = 'created' AND $11::text = 'create')
      RETURNING i.id`,
  [key, item.teamId, replyId, item.workspace, item.from, item.masked, item.company, item.campaignId, item.at, item.why, kind]);
  return !!r.rowCount;
}
async function note(db: Db, key: string, status: string, replyId: number, item: Record<string, unknown>, emailsRec = '') {
  await db.query(`INSERT INTO inbox_reconcile_items (conv_key, team_id, reply_id, status, workspace, from_name, from_masked, company, campaign_id, reply_at, why, emails_rec, reply_uuid, recovered_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULLIF($12,''),$13, CASE WHEN $4 IN ('created','updated') THEN now() END)
      ON CONFLICT (conv_key) DO UPDATE SET status=EXCLUDED.status, reply_id=EXCLUDED.reply_id, reply_at=EXCLUDED.reply_at, why=EXCLUDED.why, workspace=EXCLUDED.workspace,
        from_name=EXCLUDED.from_name, from_masked=EXCLUDED.from_masked, company=EXCLUDED.company, campaign_id=EXCLUDED.campaign_id, reply_uuid=EXCLUDED.reply_uuid,
        emails_rec=COALESCE(EXCLUDED.emails_rec, inbox_reconcile_items.emails_rec), recovered_at=COALESCE(EXCLUDED.recovered_at, inbox_reconcile_items.recovered_at), updated_at=now()
      WHERE inbox_reconcile_items.status NOT IN ('created','updated') OR EXCLUDED.status IN ('created','updated','failed') OR inbox_reconcile_items.reply_id <> EXCLUDED.reply_id`,
  [key, item.teamId, replyId, status, item.workspace, item.from, item.masked, item.company, item.campaignId, item.at, item.why, emailsRec, item.uuid ?? '']);
}

export async function reconcileReplies(db: Db, deps: ReconcileDeps, opts: ReconcileOpts): Promise<ReconcileResult> {
  const now = (deps.now ?? Date.now)();
  const o = { days: opts.days ?? 7, maxPages: opts.maxPages ?? 20, paceMs: opts.paceMs ?? 300, backoffMs: opts.backoffMs ?? 15_000 };
  const grace = (opts.graceMin ?? 10) * 60_000, maxWrites = opts.maxWrites ?? 50;
  const res: ReconcileResult = { live: opts.live, workspaces: 0, checked: 0, conversations: 0, captured: 0, missing: 0, created: 0, behind: 0, updated: 0, unmatched: 0, skipped: 0, noKeySkipped: 0, tooNew: 0, capped: 0, failed: [], unmatchedList: [], createdIds: [], message: '' };

  const listed = (await deps.workspaces()).filter((t) => !opts.onlyTeamId || t.id === opts.onlyTeamId);
  // Only workspaces with their own key are read (2026-12-01: the engine never switches workspaces); the rest are counted.
  const teams: typeof listed = [];
  for (const t of listed) if (!deps.hasOwnKey || await deps.hasOwnKey(t.id)) teams.push(t); else res.noKeySkipped++;
  res.workspaces = teams.length;
  // Workspace IDs: EmailBison workspace id → client record (the n8n intake's "Get client"; an Active record wins).
  const wsRows = await deps.at.list(WORKSPACES, `{Name}!=''`, ['ID', 'Name', 'Status'], 300, { byName: true });
  const wsByTeam = new Map<number, { rec: string; name: string }>();
  const recsByTeam = new Map<number, Set<string>>();
  for (const w of [...wsRows].sort((a, b) => Number(val(b.fields.Status) === 'Active') - Number(val(a.fields.Status) === 'Active'))) {
    const id = num(val(w.fields.ID)); if (id && !wsByTeam.has(id)) wsByTeam.set(id, { rec: w.id, name: val(w.fields.Name) });
    if (id) recsByTeam.set(id, new Set([...(recsByTeam.get(id) ?? []), w.id]));
  }
  let campaigns: Map<number, { rec: string; name: string; clients: string[] }> | null = null;
  const campaignOf = async (id: number) => {
    if (!campaigns) {
      campaigns = new Map();
      const recs = await deps.at.list(CAMPAIGNS_TABLE, `OR({ID}&''!='',{EmailBison Direct Campaign ID}&''!='',{EmailBison Generic Campaign ID}&''!='')`, [...CAMPAIGN_IDS, CAMPAIGN_NAME, CAMPAIGN_CLIENT], 5000);
      for (const r of recs) for (const f of CAMPAIGN_IDS) {
        const m = /(\d+)\s*$/.exec(val(r.fields[f])); const x = m ? Number(m[1]) : 0;
        const clients = (Array.isArray(r.fields[CAMPAIGN_CLIENT]) ? r.fields[CAMPAIGN_CLIENT] as unknown[] : []).map((c: any) => (typeof c === 'string' ? c : c?.id)).filter((c): c is string => typeof c === 'string');
        if (x > 0 && !campaigns.has(x)) campaigns.set(x, { rec: r.id, name: val(r.fields[CAMPAIGN_NAME]), clients });
      }
    }
    return campaigns.get(id) ?? null;
  };
  let writes = 0, updates = 0;

  for (const t of teams) {
    let rows: any[];
    try {
      const got = await recentReplies(deps, t.id, o, now);
      rows = got.rows; if (got.capped) res.failed.push(`${t.name} (${t.id}): more than ${o.maxPages} pages of replies in ${o.days} days; only the newest ${rows.length} were checked`);
    } catch (e) { res.failed.push(`${t.name} (${t.id}): ${String((e as Error).message ?? e).slice(0, 140)}`); continue; }
    const ws = wsByTeam.get(t.id);
    // Newest reply per conversation (the n8n intake keeps one row per workspace + lead + campaign, holding the latest reply).
    const conv = new Map<string, any>();
    for (const r of rows) {
      if (isBounce(r) || !str(r?.from_email_address)) continue;
      if (ago(now, str(r.date_received ?? r.created_at)) < grace) { res.tooNew++; continue; }
      res.checked++;
      // An untracked reply (no campaign) is one conversation per sender, like the n8n untracked intake's rows.
      const key = num(r.campaign_id) ? `${t.id}:${num(r.lead_id ?? r.lead?.id) || `r${num(r.id)}`}:${num(r.campaign_id)}` : untrackedKey(t.id, str(r.from_email_address));
      const prev = conv.get(key);
      if (!prev || Date.parse(str(r.date_received)) > Date.parse(str(prev.date_received))) conv.set(key, r);
    }
    res.conversations += conv.size;
    if (!conv.size) { await db.query(`UPDATE inbox_reconcile_items SET status='resolved', updated_at=now() WHERE team_id=$1 AND status='unmatched'`, [t.id]); continue; }
    // The Emails rows of these leads in this workspace (n8n's own lookup), 40 leads per read.
    const leadIds = [...new Set([...conv.values()].map((r) => num(r.lead_id ?? r.lead?.id)).filter(Boolean))];
    const existing: { id: string; fields: Record<string, unknown> }[] = [];
    for (let i = 0; i < leadIds.length; i += 40) {
      const part = leadIds.slice(i, i + 40);
      existing.push(...await deps.at.list(EMAILS, `AND({Workspace ID (Bison)}&''='${t.id}',OR(${part.map((id) => `{lead_id}=${id}`).join(',')}))`,
        [XE.leadId, XE.campaignId, EF.replyId, EF.latestReplyAt, EF.dnc, EF.workspace], 400));
    }
    // Untracked replies: their rows (n8n's untracked intake, or ours) by reply id, and by sender on "Untracked Reply" rows.
    const untrackedRows: { id: string; fields: Record<string, unknown> }[] = [];
    const loose = [...conv.values()].filter((r) => !num(r.campaign_id));
    if (ws && loose.length) {
      const readF = [EF.replyId, EF.latestReplyAt, EF.dnc, EF.workspace, EF.leadEmail, EF.campaign];
      for (let i = 0; i < loose.length; i += 40) {
        const part = loose.slice(i, i + 40);
        untrackedRows.push(...await deps.at.list(EMAILS, `AND({Workspace ID (Bison)}&''='${t.id}',OR(${part.map((r) => `{reply_message_id}='${num(r.id)}'`).join(',')}))`, readF, 100));
        untrackedRows.push(...await deps.at.list(EMAILS, `AND({Workspace ID (Bison)}&''='${t.id}',{Campaign Name}='${UNTRACKED_CAMPAIGN}',OR(${part.map((r) => `{Leads Email}=${quoteF(str(r.from_email_address).toLowerCase())}`).join(',')}))`, readF, 200));
      }
    }
    const untrackedRowOf = (r: any) => untrackedRows.find((x) => num(val(x.fields[EF.replyId])) === num(r.id))
      ?? untrackedRows.filter((x) => val(x.fields[EF.leadEmail]).toLowerCase() === str(r.from_email_address).toLowerCase() && val(x.fields[EF.campaign]) === UNTRACKED_CAMPAIGN)
        .sort((a, b) => val(b.fields[EF.latestReplyAt]).localeCompare(val(a.fields[EF.latestReplyAt])))[0];
    const stillUnmatched: string[] = [];
    for (const [key, r] of conv) {
      const replyId = num(r.id), leadId = num(r.lead_id ?? r.lead?.id), campaignId = num(r.campaign_id);
      const item = { teamId: t.id, workspace: t.name, from: str(r.from_name).slice(0, 120), masked: maskEmail(r.from_email_address), company: str(r?.lead?.company).slice(0, 160),
        campaignId: campaignId || null, at: str(r.date_received) || null, uuid: str(r.uuid), why: '' };
      const unmatched = async (why: string) => {
        res.unmatched++;
        const u: Unmatched = { teamId: t.id, workspace: t.name, replyId, from: `${item.from}${item.from ? ' ' : ''}<${item.masked}>`, company: item.company, campaignId: campaignId || null, at: item.at ?? '', why, link: item.uuid ? `https://send.dulcy.io/inbox?reply_uuid=${encodeURIComponent(item.uuid)}` : '' };
        res.unmatchedList.push(u); stillUnmatched.push(key);
        await note(db, key, 'unmatched', replyId, { ...item, why });
      };
      const row = !campaignId ? untrackedRowOf(r) : leadId ? existing.find((x) => num(x.fields[XE.leadId]) === leadId && num(val(x.fields[XE.campaignId])) === campaignId) : undefined;
      if (row) {
        const latest = Date.parse(val(row.fields[EF.latestReplyAt]));
        if (num(val(row.fields[EF.replyId])) === replyId || (Number.isFinite(latest) && latest >= Date.parse(str(r.date_received)) - 120_000)) { res.captured++; continue; }
        // The row exists but the newest reply never reached it.
        res.behind++;
        // The same filter on a newer untracked message: an automatic reply or bulk mail never replaces the real one.
        if (!campaignId && (r.automated_reply === true || r.automated_reply === 1 || looksBulk(r))) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'untracked automatic reply / bulk mail: the row is left as is' }); continue; }
        if (row.fields[EF.dnc] === true) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'behind, but the row is Do Not Contact: left as is' }); continue; }
        if (!opts.live) { await note(db, key, 'would_update', replyId, { ...item, why: 'the newest reply is not on its Emails row' }, row.id); continue; }
        if (updates >= maxWrites) { res.capped++; continue; }
        if (!await claim(db, key, 'update', replyId, { ...item, why: 'behind' })) { res.captured++; continue; }
        try {
          await deps.at.update(EMAILS, row.id, { [EF.latestReply]: replyText(r), [EF.replyId]: String(replyId), [EF.replyUuid]: item.uuid, [EF.lastSent]: 'Last Email Sent By Prospect' });
          updates++; res.updated++;
          await note(db, key, 'updated', replyId, { ...item, why: 'the newest reply was written to its Emails row' }, row.id);
        } catch (e) { await note(db, key, 'failed', replyId, { ...item, why: `update failed: ${String((e as Error).message).slice(0, 160)}` }, row.id); res.failed.push(`${t.name}: row ${row.id} not updated`); }
        continue;
      }
      // No row for this conversation.
      if (!ws) { await unmatched(`workspace ${t.id} (${t.name}) is not in the client records (Workspaces)`); continue; }
      if (!campaignId) {
        // Alex 2026-11-28: an untracked reply to a known client goes to the Inbox (New replies), never Unsorted. The
        // existing filter applies first: automatic replies and bulk mail here, then the n8n intake's own classifier
        // (spam, promotions, other people's cold emails are dropped, never written).
        if (r.automated_reply === true || r.automated_reply === 1) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'untracked automatic reply (out of office): not written' }); continue; }
        if (looksBulk(r)) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'untracked bulk mail / newsletter: not written' }); continue; }
        const before = (await db.query(`SELECT status FROM inbox_reconcile_items WHERE conv_key=$1 AND reply_id=$2`, [key, replyId])).rows[0];
        if (before && ['skipped', 'created'].includes(String(before.status))) { res.skipped += before.status === 'skipped' ? 1 : 0; res.captured += before.status === 'created' ? 1 : 0; continue; }
        if (!deps.classify) { await unmatched('an untracked reply (the untracked filter is not available: no ANTHROPIC_API_KEY)'); continue; }
        res.missing++;
        if (!opts.live) { await note(db, key, 'would_create', replyId, { ...item, why: 'untracked reply to a known client: the filter runs, then it is written (dry run: not created)' }); continue; }
        if (writes >= maxWrites) { res.capped++; continue; }
        if (!await claim(db, key, 'create', replyId, { ...item, why: 'untracked' })) continue;
        let category: UntrackedCategory;
        try { category = await deps.classify(r, t.id); } catch (e) {
          await note(db, key, 'failed', replyId, { ...item, why: `untracked filter failed: ${String((e as Error).message).slice(0, 160)}` });
          res.failed.push(`${t.name}: an untracked reply could not be checked (next run tries again)`); continue;
        }
        if (category === 'Spam') { res.missing--; res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'untracked: spam / promotion / cold email (the untracked filter): not written' }); continue; }
        try {
          const id = await deps.at.create(EMAILS, untrackedRowFor(r, { teamId: t.id, wsRec: ws.rec }, category));
          writes++; res.created++; res.createdIds.push(id);
          await note(db, key, 'created', replyId, { ...item, why: `recovered: untracked reply (${category})` }, id);
        } catch (e) {
          await note(db, key, 'failed', replyId, { ...item, why: `create failed: ${String((e as Error).message).slice(0, 160)}` });
          res.failed.push(`${t.name}: an untracked reply could not be written`);
        }
        continue;
      }
      const camp = await campaignOf(campaignId);
      if (!camp) { await unmatched(`campaign ${campaignId} is not in the campaign records`); continue; }
      // 2026-11-30 (a Twenty West reply written as Human Marketing's, shown in Human Marketing's portal): the shared key can
      // be switched to another workspace by another tool mid-read, and the replies list answered for THAT workspace without
      // an error. Since 2026-12-01 every workspace is read with its own key and never switched (that cannot happen); the
      // check stays on as the backstop (a wrong key pasted into Airtable, a mislinked campaign).
      if (camp.clients.length && !camp.clients.some((c) => recsByTeam.get(t.id)?.has(c))) { await unmatched(`campaign ${campaignId} belongs to another workspace's client (the EmailBison key was on another workspace during the read): not written`); continue; }
      if (r.automated_reply === true || r.automated_reply === 1) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'automatic reply (out of office): not recreated' }); continue; }
      if (looksBulk(r)) { res.skipped++; await note(db, key, 'skipped', replyId, { ...item, why: 'bulk mail / newsletter: not recreated' }); continue; }
      res.missing++;
      if (!opts.live) { await note(db, key, 'would_create', replyId, { ...item, why: 'no Emails row (dry run: not created)' }); continue; }
      if (writes >= maxWrites) { res.capped++; continue; }
      if (!await claim(db, key, 'create', replyId, { ...item, why: 'missing' })) continue;
      try {
        const id = await deps.at.create(EMAILS, emailsRowFor(r, { teamId: t.id, wsRec: ws.rec }, camp));
        writes++; res.created++; res.createdIds.push(id);
        await note(db, key, 'created', replyId, { ...item, why: 'recovered: the Emails row was missing' }, id);
      } catch (e) {
        await note(db, key, 'failed', replyId, { ...item, why: `create failed: ${String((e as Error).message).slice(0, 160)}` });
        res.failed.push(`${t.name}: a missing reply could not be written`);
      }
    }
    // This workspace was read in full: an unmatched reply not seen any more (its row appeared, or it left the window) leaves the HQ list.
    await db.query(`UPDATE inbox_reconcile_items SET status='resolved', updated_at=now() WHERE team_id=$1 AND status='unmatched' AND NOT (conv_key = ANY($2))`, [t.id, stillUnmatched]);
  }
  const verb = opts.live ? 'recovered' : 'would be recovered (dry run)';
  res.message = `${res.checked} replies checked in ${res.workspaces} workspace${res.workspaces === 1 ? '' : 's'} (${res.conversations} conversations): `
    + `${res.missing} missing → ${opts.live ? res.created : res.missing} ${verb}; ${res.behind} row${res.behind === 1 ? '' : 's'} behind${opts.live ? ` → ${res.updated} updated` : ''}; ${res.unmatched} unmatched`
    + `${res.skipped ? `; ${res.skipped} skipped (automatic / bulk / DNC)` : ''}${res.noKeySkipped ? `; ${skippedNoKeyLine(res.noKeySkipped)}` : ''}${res.capped ? `; ${res.capped} left for the next run (limit ${maxWrites})` : ''}${res.failed.length ? `; ${res.failed.length} problem(s)` : ''}`;
  return res;
}

/** HQ: what the Inbox shows. "N replies recovered today" (ET day), the unmatched list (7 days, newest first), the last run. */
export async function reconcileView(db: Db, cfg: { dryRun: boolean; liveStages: string[] }) {
  const today = (await db.query(`SELECT
      count(*) FILTER (WHERE status='created' AND (recovered_at AT TIME ZONE 'America/New_York')::date = (now() AT TIME ZONE 'America/New_York')::date)::int AS recovered,
      count(*) FILTER (WHERE status='updated' AND (recovered_at AT TIME ZONE 'America/New_York')::date = (now() AT TIME ZONE 'America/New_York')::date)::int AS updated
    FROM inbox_reconcile_items`)).rows[0];
  const unmatched = (await db.query(`SELECT team_id, reply_id, workspace, from_name, from_masked, company, campaign_id, reply_at, why, reply_uuid FROM inbox_reconcile_items
    WHERE status='unmatched' AND updated_at > now() - interval '7 days' ORDER BY reply_at DESC NULLS LAST LIMIT 100`)).rows;
  const recovered = (await db.query(`SELECT workspace, from_name, from_masked, company, reply_at, emails_rec, status FROM inbox_reconcile_items
    WHERE status IN ('created','updated') AND recovered_at > now() - interval '7 days' ORDER BY recovered_at DESC LIMIT 50`)).rows;
  const last = (await db.query(`SELECT * FROM inbox_reconcile_runs ORDER BY id DESC LIMIT 1`)).rows[0];
  const live = !(cfg.dryRun && !cfg.liveStages.includes('inbox.reconcile'));
  const n = Number(today.recovered);
  return {
    live, recoveredToday: n, updatedToday: Number(today.updated),
    line: live ? `${n} repl${n === 1 ? 'y' : 'ies'} recovered today` : 'Reply check is in dry run: missing replies are listed, not written (add inbox.reconcile to LIVE_STAGES)',
    unmatched: unmatched.map((u) => ({ workspace: String(u.workspace), from: `${u.from_name ? `${u.from_name} ` : ''}<${u.from_masked}>`, company: String(u.company ?? ''), campaignId: u.campaign_id === null ? null : Number(u.campaign_id),
      at: u.reply_at ? new Date(u.reply_at).toISOString() : '', why: String(u.why), link: u.reply_uuid ? `https://send.dulcy.io/inbox?reply_uuid=${encodeURIComponent(String(u.reply_uuid))}` : '' })),
    recovered: recovered.map((x) => ({ workspace: String(x.workspace), from: `${x.from_name ? `${x.from_name} ` : ''}<${x.from_masked}>`, company: String(x.company ?? ''), at: x.reply_at ? new Date(x.reply_at).toISOString() : '', threadId: String(x.emails_rec ?? ''), how: x.status === 'created' ? 'row created' : 'newest reply added' })),
    lastRun: last ? { at: new Date(last.finished_at).toISOString(), dryRun: !!last.dry_run, scope: String(last.scope), checked: last.checked, missing: last.missing, created: last.created, behind: last.behind, updated: last.updated, unmatched: last.unmatched, problems: last.failed ?? [] } : null,
  };
}

/**
 * The EmailBison side of the job: the admin (shared) key only lists the workspaces (GET /api/workspaces, no switch); each
 * workspace is read with its own key (EMAILBISON_KEY_WS<ID>, or Airtable's "EmailBison API" at runtime). A workspace with
 * no own key is skipped: the engine never calls switch-workspace (Alex 2026-12-01).
 */
export function reconcileBison(cfg: { emailBisonKeys: Record<string, string>; emailBisonBaseUrl: string; bounceCheckKey: string; airtableApiKey?: string; airtableBaseId?: string; airtableBaseUrl?: string }): Pick<ReconcileDeps, 'workspaces' | 'bison' | 'hasOwnKey'> {
  const apiKey = cfg.emailBisonKeys[cfg.bounceCheckKey];
  return {
    workspaces: () => createBisonClient({ apiKey, baseUrl: cfg.emailBisonBaseUrl }).listWorkspaces(),
    bison: (teamId) => bisonForTeam(cfg, cfg.bounceCheckKey, teamId),
    hasOwnKey: (teamId) => loadOwnKey(cfg, teamId),
  };
}

export const reconcileStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const apiKey = cfg.emailBisonKeys[cfg.bounceCheckKey];
  if (!apiKey) throw new PermanentError(`no EmailBison key on the server named EMAILBISON_KEY_${cfg.bounceCheckKey.toUpperCase()} (BOUNCE_CHECK_KEY)`);
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const onlyTeamId = num(ctx.job.input.teamId);
  const live = !ctx.dryRun;
  // The untracked-reply filter: the n8n untracked intake's classifier, one call per reply (a receipt each; a reply
  // already judged is never sent again: inbox_reconcile_items). Only live runs call it.
  const claude = live && cfg.anthropicApiKey ? createClaude({ tag: { agent: 'Echo', job: 'lost replies' }, apiKey: cfg.anthropicApiKey, model: cfg.echoModel, baseURL: cfg.anthropicBaseUrl }) : null;
  const classify = claude ? (x: any, teamId: number) => ctx.paid({
    callKey: `untracked:${teamId}:${num(x?.id)}`, provider: 'anthropic', units: 1,
    run: async () => (await claude.structured(UntrackedSchema, [UNTRACKED_FILTER_PROMPT], '', untrackedInput(str(x?.subject ?? x?.email_subject), replyText(x)), 'low')).category,
    dryRunResult: () => 'Not Sure' as UntrackedCategory,
  }) : (!live ? async () => 'Not Sure' as UntrackedCategory : undefined); // a dry run never calls it (it only lists)
  const r = await reconcileReplies(ctx.db, {
    at, classify,
    ...reconcileBison(cfg),
    ...(cfg.reconcilePaceMs === 0 ? { sleep: async () => undefined } : {}),
  }, { live, onlyTeamId, days: cfg.reconcileDays, maxPages: cfg.reconcileMaxPages, graceMin: cfg.reconcileGraceMin, maxWrites: cfg.reconcileMaxWrites, paceMs: cfg.reconcilePaceMs, jobId: ctx.job.id });
  await ctx.db.query(`INSERT INTO inbox_reconcile_runs (job_id, scope, dry_run, workspaces, checked, conversations, missing, created, behind, updated, unmatched, skipped, failed)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [ctx.job.id, onlyTeamId ? `workspace ${onlyTeamId}` : 'all', !live, r.workspaces, r.checked, r.conversations, r.missing, r.created, r.behind, r.updated, r.unmatched, r.skipped, JSON.stringify(r.failed.slice(0, 40))]);
  // Activity Log: a run that found something (a clean hourly check writes nothing there; HQ shows the last run).
  if (r.missing || r.behind || r.unmatched || r.failed.length) {
    await logActivity(cfg, {
      event: live ? `Inbox check: ${r.created} repl${r.created === 1 ? 'y' : 'ies'} recovered, ${r.updated} updated, ${r.unmatched} unmatched` : `Inbox check (dry run): ${r.missing} missing, ${r.behind} behind, ${r.unmatched} unmatched`,
      type: live && (r.created || r.updated) ? 'Fixed' : 'Detected', agent: 'Echo', jobId: ctx.job.id,
      details: [r.message, ...r.unmatchedList.slice(0, 15).map((u) => `Unmatched: ${u.workspace} · ${u.from}${u.company ? ` (${u.company})` : ''} · ${u.why}`), ...r.failed.slice(0, 10).map((f) => `Problem: ${f}`)].join('\n'),
    }, at);
  }
  // A recovered interested reply is Echo's work now: start Echo at once (it drafts; nothing is sent without approval).
  if (r.created || r.updated) {
    const { seanIsOn } = await import('../instant/jobs.js');
    if (seanIsOn(cfg)) { const { trigger } = await import('../instant/trigger.js'); await trigger(ctx.db, cfg, { kind: 'sean.draft', recordId: 'sean', reason: `inbox.reconcile ${ctx.job.id} recovered ${r.created + r.updated} repl${r.created + r.updated === 1 ? 'y' : 'ies'}` }); }
  }
  const { createdIds, unmatchedList, ...rest } = r;
  return { ...rest, dryRun: !live, created: r.created, unmatchedList: unmatchedList.slice(0, 25), createdCount: createdIds.length };
};
