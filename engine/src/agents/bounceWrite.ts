// inbox.bounce_write (Airtable step 4, Alex 2026-12-11: "start step 4 with the 3 small writers"). The engine's copy of
// the n8n workflow "[Inbox Management] Bounce Data Tracker" (nioXwxwNYsuBbHIOouCuW, live version read 2026-12-11):
// EmailBison's email_bounced webhook → the Emails row for that lead + mailbox gets Lead Status Bounced, Bounce Code
// and Bounce Type (parsed from the delivery notice exactly as n8n does); a lead with no row gets one, with the same
// fields n8n writes. Then the bounce check runs (already wired to the same event).
//   Off unless ENGINE_BOUNCE_WRITES=on. Dry run (logs what it would write, writes nothing) unless inbox.bounce_write
//   is in LIVE_STAGES. Order to switch: on + dry run beside n8n, compare, then live + n8n workflow off (Alex's OK).
// Writes only our own Emails table. Never EmailBison, Slack or a prospect. A create is claimed in Postgres first
// (bounce_write_claims), so two runs never make the same row twice.
import type { Db } from '../db/pool.js';
import type { Stage } from '../stages/index.js';
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import { createAirtableClient } from '../providers/airtable.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { PermanentError, NeedsReviewError } from '../errors.js';
import { EMAILS, EF, val } from './emailsFields.js';
import { XE } from './reconcile.js';
import { logActivity } from '../activity.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
/** Emails fields this writer uses beyond EF / XE. */
export const BW = { bounceType: 'fldZBjkt6nS9Ezupd', bounceCode: 'fldXVoZUzByVTFmqo', espTag: 'fldD5cEvVI13RUIou' } as const;
/** The Bounce Code choices Airtable has (n8n's list); any other code is stored as "Unk". */
export const BOUNCE_CODES = new Set(['554', '553', '552', '551', '550', '452', '451', '450', '421', '454', '521', '479', '503', '525', '528', '571', '500', '517', '501', '530']);

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const isNum = (v: unknown) => /^\d+$/.test(str(v));

export interface BouncePrev { id?: string; type?: string | null; code?: string | null; status?: string; latest?: string }
export interface BounceParse { code: string; type: 'Hard Bounce' | 'Soft Bounce' | null; notice: string; isDelay: boolean; smtp: string | null }

/** n8n's "Code in JavaScript" node, as is: the SMTP code and bounce type from the notice; a weaker later notice never overwrites a stronger one. Pure. */
export function parseBounce(reply: { text_body?: unknown; html_body?: unknown }, prev: BouncePrev = {}): BounceParse {
  const texts = [reply.text_body, reply.html_body].filter((v): v is string => typeof v === 'string')
    .map((v) => v.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' '));
  const patterns = [
    /(?:^|\n)\s*Diagnostic-Code:\s*smtp\s*;\s*([45]\d{2})(?=[\s-]|$)/im,
    /\b(?:SMTP(?:\s+(?:error|reply|response|status|code))?|remote server returned|server (?:said|returned)|SMTP error from remote mail server[^\n]*?:)\s*[:=]?\s*["']?([45]\d{2})(?=[\s-]|$)/i,
    /(?:^|\n)\s*([45]\d{2})[ -]+[45]\.\d{1,3}\.\d{1,3}(?=\s|$)/m,
    /(?:^|\n)\s*([45]\d{2})[ -]+(?:requested action (?:not taken|aborted)|(?:mailbox|user|recipient|address) (?:unavailable|unknown|not found|does not exist|rejected)|no such (?:user|mailbox)|message (?:rejected|blocked)|service (?:unavailable|not available)|relay(?:ing)? (?:denied|not permitted))/im,
    /(?:The response (?:from the remote server )?was:|Status code:)\s*\n*\s*([45]\d{2})(?=[\s-]|$)/i,
  ];
  let smtp: string | null = null;
  for (const p of patterns) { for (const t of texts) { const m = t.match(p); if (m) { smtp = m[1]; break; } } if (smtp) break; }
  const notice = texts.join('\n');
  const isDelay = /\*\*\s*Delivery incomplete\s*\*\*|temporary problem delivering|will retry for|delivery (?:has been |is )?delayed|\(Delay\)|has not yet been delivered|warning message only/i.test(notice);
  const isFinal = /\*\*\s*(?:Address not found|Message not delivered|Message blocked|Message rejected)\s*\*\*|This is a permanent error|permanent(?:ly)? fail|Delivery has failed to these recipients|could not be delivered to one or more|Undeliverable:|Mail delivery failed|retry timeout exceeded/i.test(notice);
  const parsedType = isDelay ? 'Soft Bounce' : smtp ? (smtp.startsWith('4') ? 'Soft Bounce' : 'Hard Bounce') : isFinal ? 'Hard Bounce' : null;
  const parsedCode = smtp && BOUNCE_CODES.has(smtp) ? smtp : 'Unk';
  const rank = (t: string | null | undefined) => (t === 'Hard Bounce' ? 2 : t === 'Soft Bounce' ? 1 : 0);
  const prevType = typeof prev.type === 'string' ? prev.type : null;
  const prevCode = typeof prev.code === 'string' ? prev.code : null;
  const newWins = !prev.id || rank(parsedType) > rank(prevType) || (rank(parsedType) === rank(prevType) && (parsedCode !== 'Unk' || !prevCode || prevCode === 'Unk'));
  const prevIsBounceRow = !prev.id || prev.status === 'Bounced';
  return {
    code: newWins ? parsedCode : (prevCode || parsedCode),
    type: (newWins ? parsedType : prevType) as BounceParse['type'],
    notice: newWins && prevIsBounceRow ? str(reply.text_body ?? prev.latest ?? '') : str(prev.latest ?? ''),
    isDelay, smtp,
  };
}

export interface BounceDeps {
  at: Pick<AirtableClient, 'list' | 'create' | 'update'>;
  /** EmailBison GET /api/leads/{id} with that workspace's own key: the company and the first tag. */
  lead: (teamId: number, leadId: number) => Promise<{ company?: string; tag?: string | null }>;
  db: Db;
  live: boolean;
  jobId?: number | string;
  sleep?: (ms: number) => Promise<void>;
}
export interface BounceResult { action: 'updated' | 'created' | 'would_update' | 'would_create' | 'skipped'; recordId?: string; fields: Record<string, unknown>; message: string }

/** The bounce write for one email_bounced webhook body. */
export async function writeBounce(deps: BounceDeps, body: any): Promise<BounceResult> {
  const b = body && typeof body === 'object' ? body : {}, d = b.data ?? {}, reply = d.reply ?? {};
  const ws = str(b.event?.workspace_id).trim(), campaign = str(d.campaign?.id).trim(), lead = str(d.lead?.id).trim();
  const mailbox = str(d.sender_email?.email).trim().toLowerCase();
  if (![ws, campaign, lead].every(isNum)) throw new NeedsReviewError('Bounce conversation identity incomplete (workspace, campaign or lead id missing); nothing written');
  if (!/^[a-z0-9.!#$%&*+/?^_`{|}~=-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(mailbox)) throw new NeedsReviewError('Bounce sender mailbox invalid; nothing written');
  // Same lookups as n8n: the client (Workspace IDs by ID), the conversation (workspace + campaign + lead + mailbox), the campaign.
  const client = (await deps.at.list(WORKSPACES, `{ID} = ${Number(ws)}`, [], 1))[0];
  const rowFormula = `AND({Workspace ID (Bison)}='${ws}',{campaign_id}='${campaign}',{lead_id}=${lead},LOWER({Inbox Email})='${mailbox.replace(/'/g, "\\'")}')`;
  const readFields = [EF.leadStatus, EF.latestReply, BW.bounceType, BW.bounceCode, XE.campaignLink];
  const rows = await deps.at.list(EMAILS, rowFormula, readFields, 2);
  if (rows.length > 1) throw new NeedsReviewError('Multiple bounce conversations require reconciliation; no record changed');
  const camps = await deps.at.list(CAMPAIGNS, `AND({ID} = ${Number(campaign)}, FIND(',${ws},', ',' & ARRAYJOIN({campaign_workspace_id}, ',') & ',') > 0)`, [], 3);
  const uniq = [...new Set(camps.map((c) => c.id).filter((id) => id.startsWith('rec')))];
  const campaignRec = uniq.length === 1 ? uniq[0] : null;
  const info = await deps.lead(Number(ws), Number(lead)).catch(() => ({} as { company?: string; tag?: string | null }));

  const prevOf = (r?: AirtableRecord): BouncePrev => r ? { id: r.id, type: val(r.fields[BW.bounceType]) || null, code: val(r.fields[BW.bounceCode]) || null, status: val(r.fields[EF.leadStatus]), latest: str(r.fields[EF.latestReply]) } : {};
  const updateFields = (r: AirtableRecord) => {
    const p = parseBounce(reply, prevOf(r));
    const existing = Array.isArray(r.fields[XE.campaignLink]) ? r.fields[XE.campaignLink] as string[] : [];
    return {
      [XE.campaignLink]: campaignRec ? [campaignRec] : existing,
      [BW.bounceCode]: p.code.trim() || 'Unknown', [BW.bounceType]: p.type, [EF.leadStatus]: 'Bounced',
      [EF.latestReply]: p.notice ?? str(reply.text_body),
    };
  };
  if (rows[0]) {
    const fields = updateFields(rows[0]);
    if (!deps.live) return { action: 'would_update', recordId: rows[0].id, fields, message: `Dry run: would mark ${rows[0].id} Bounced (${fields[BW.bounceType] ?? 'type unknown'}, code ${fields[BW.bounceCode]})` };
    await deps.at.update(EMAILS, rows[0].id, fields);
    return { action: 'updated', recordId: rows[0].id, fields, message: `Marked ${rows[0].id} Bounced (${fields[BW.bounceType] ?? 'type unknown'}, code ${fields[BW.bounceCode]})` };
  }
  const p = parseBounce(reply, {});
  const fields: Record<string, unknown> = {
    [XE.esp]: 'Bison', [XE.leadId]: Number(lead), [XE.campaignLink]: campaignRec ? [campaignRec] : [],
    [EF.leadName]: `${str(d.lead?.first_name)} ${str(d.lead?.last_name)}`, [EF.replyUuid]: str(reply.uuid),
    [BW.bounceCode]: p.code.trim() || 'Unknown', [BW.bounceType]: p.type, [XE.inboxEmail]: str(d.sender_email?.email),
    [EF.leadStatus]: 'Bounced', [EF.leadEmail]: str(d.lead?.email), [XE.campaignId]: campaign, [EF.company]: str(info.company),
    [EF.latestReply]: str(reply.text_body), [EF.subject]: str(reply.email_subject), [EF.campaign]: str(d.campaign?.name),
    [XE.clients]: client ? [client.id] : [], [XE.emailStatsId]: str(d.sender_email?.id), [EF.lastSent]: 'Last Email Sent By Prospect',
    [EF.replyId]: str(reply.id), [EF.history]: str(reply.text_body), [EF.workspace]: ws, [BW.espTag]: info.tag ?? null,
  };
  for (const k of Object.keys(fields)) if (fields[k] === null || fields[k] === '') delete fields[k];
  if (!deps.live) return { action: 'would_create', fields, message: `Dry run: would create a Bounced row for ${str(d.lead?.email)} (${p.type ?? 'type unknown'}, code ${fields[BW.bounceCode]})` };
  // Claim first (as n8n does): a second run for the same conversation waits for the first row instead of making another.
  const key = ['emailbison', ws, campaign, lead, mailbox].join(':');
  const claimed = (await deps.db.query(`INSERT INTO bounce_write_claims (conversation_key, job_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING conversation_key`, [key, String(deps.jobId ?? '')])).rows.length > 0;
  if (!claimed) {
    await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5000);
    const again = await deps.at.list(EMAILS, rowFormula, readFields, 2);
    if (again.length !== 1) throw new NeedsReviewError('Claimed bounce conversation is not uniquely saved yet; left for review');
    const f2 = updateFields(again[0]);
    await deps.at.update(EMAILS, again[0].id, f2);
    return { action: 'updated', recordId: again[0].id, fields: f2, message: `Marked ${again[0].id} Bounced (made by another run)` };
  }
  const id = await deps.at.create(EMAILS, fields);
  return { action: 'created', recordId: id, fields, message: `Created Bounced row ${id} for ${str(d.lead?.email)} (${p.type ?? 'type unknown'}, code ${fields[BW.bounceCode]})` };
}

export const bounceWriteStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const lead = async (teamId: number, leadId: number) => {
    const r = await bisonForTeam(cfg, cfg.bounceCheckKey, teamId).raw('GET', `/api/leads/${leadId}`);
    const dd = r?.data ?? r ?? {};
    return { company: str(dd.company), tag: dd.tags?.[0]?.name ?? null };
  };
  const r = await writeBounce({ at, lead, db: ctx.db, live: !ctx.dryRun, jobId: ctx.job.id }, ctx.job.input.body);
  if (r.action === 'created' || r.action === 'updated') {
    await logActivity(cfg, { event: `Bounce recorded: ${r.message}`, type: 'Info', agent: 'Echo', jobId: ctx.job.id }, at).catch(() => undefined);
  }
  return { message: r.message, action: r.action, recordId: r.recordId, dryRun: ctx.dryRun, fields: r.fields };
};
