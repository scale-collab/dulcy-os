// Airtable step 4, writer 3 of 3 (Alex 2026-12-11: "yeah while we wait you can start"): the engine's copy of n8n's
// "[INBOX MANAGER] Bison Untracked Replies" (40Eey0ohIWGjjEwp, live version of 2026-12-01). An EmailBison "untracked
// reply" comes from someone who is not a lead in a campaign (a forward to a colleague, a reply to the client's own
// mail, or junk). Same steps as n8n:
//   1. a bounce notice or a MANUAL_EMAIL_SENT event is ignored;
//   2. the workspace must be a client in Workspace IDs with Status Active;
//   3. a reply already in Emails (reply_message_id) is never written twice;
//   4. first pass, n8n's "Sentiment" question (4 answers). Interested: an Interested row (Pipeline Stage New Interested),
//      a post in #bison-replies, the reply marked interested in EmailBison, and a post in the client's own Slack
//      channel when the client is not Dulcy and wants interested leads in Slack (portal notification settings);
//   5. otherwise n8n's five-way filter: Spam is dropped; Not Interested / Out Of Office / Not Sure get their row.
//      One difference: n8n drops a reply the second pass calls Interested (its switch has no Interested branch). The
//      engine writes it as Not Sure, so a person sees it (rule: no lost replies).
// Off unless ENGINE_UNTRACKED_WRITES=on; a dry run (says what it would do, no AI call, nothing written or posted) unless
// inbox.untracked_write is in LIVE_STAGES. n8n stays on until Alex turns it off.
import type { Db } from '../db/pool.js';
import type { Stage } from './../stages/index.js';
import type { AirtableClient } from '../providers/airtable.js';
import { createAirtableClient } from '../providers/airtable.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { createSlackClient } from '../providers/slack.js';
import { createClaude } from '../providers/claude.js';
import { PermanentError } from '../errors.js';
import { EMAILS, EF } from './emailsFields.js';
import { XE, replyText, UNTRACKED_CAMPAIGN } from './reconcile.js';
import { UNTRACKED_FILTER_PROMPT, UntrackedSchema, untrackedInput, UNTRACKED_SENTIMENT_PROMPT, SentimentSchema, sentimentInput, type UntrackedCategory, type SentimentCategory } from './untrackedFilter.js';
import { logActivity } from '../activity.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const BISON_REPLIES = 'bison-replies';
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** n8n's "If Reply Bounced": a bounce notice, a Mixmax shield reply, or a manual send is not an untracked reply. Pure. */
export function notAReply(b: any): string | null {
  const r = b?.data?.reply ?? {};
  const subject = str(r.email_subject), from = str(r.from_name);
  if (str(r.type) === 'Bounced') return 'a bounce';
  if (/Delivery Status Notification|Email Delivery|couldn't be delivered/.test(subject) || from.includes('Mail Delivery')) return 'a bounce notice';
  if (str(r.from_email_address) === 'shield@mixmax.com') return 'a Mixmax shield reply';
  if (str(b?.event?.type) === 'MANUAL_EMAIL_SENT') return 'a manual send';
  return null;
}

export type RowCategory = 'Interested' | 'Not Interested' | 'Out Of Office' | 'Not Sure';
/** The Emails row n8n's "Create Lead + Response" nodes write, field for field. Empty values are left out. Pure. */
export function untrackedRow(b: any, wsRec: string, category: RowCategory): Record<string, unknown> {
  const d = b?.data ?? {}, r = d.reply ?? {};
  const text = replyText(r);
  const f: Record<string, unknown> = {
    [EF.leadName]: str(r.from_name), [EF.replyUuid]: str(r.uuid), [XE.inboxEmail]: str(d.sender_email?.email),
    [EF.leadEmail]: str(r.from_email_address), [EF.latestReply]: text, [EF.subject]: str(r.email_subject),
    [EF.campaign]: UNTRACKED_CAMPAIGN, [XE.clients]: [wsRec], [XE.emailStatsId]: str(d.sender_email?.id),
    [EF.lastSent]: 'Last Email Sent By Prospect', [EF.replyId]: str(r.id), [EF.history]: text, [EF.workspace]: str(b?.event?.workspace_id),
    ...(category === 'Not Sure' ? {} : { [EF.leadStatus]: category }),
    ...(category === 'Interested' ? { [EF.stage]: 'New Interested' } : {}),
  };
  for (const k of Object.keys(f)) if (f[k] === '' || (Array.isArray(f[k]) && !(f[k] as unknown[]).length)) delete f[k];
  return f;
}

/** n8n's two Slack texts, word for word. Pure. */
export function slackTexts(b: any): { internal: string; client: string } {
  const r = b?.data?.reply ?? {};
  return {
    internal: `✅✅✅✅✅✅✅✅✅✅ \nUntracked Reply Reply from: ${str(r.from_name)}\n\nEmail Address: ${str(r.from_email_address)} \n\n<!channel>\n✅✅✅✅✅✅✅✅✅✅`,
    client: `:star::star::star::star::star::star::star::star::star::star: *New Interested Lead* Reply from: ${str(r.from_name)}\n\nEmail Address: ${str(r.from_email_address)}\n\nMain Inbox: https://send.dulcy.io/inbox?reply_uuid=${str(r.uuid)}\n\n:star::star::star::star::star::star::star::star::star::star:`,
  };
}

export interface UntrackedDeps {
  at: Pick<AirtableClient, 'list' | 'create'>;
  db: Db;
  live: boolean;
  /** n8n's first pass ("Sentiment"). */
  sentiment: (subject: string, body: string) => Promise<SentimentCategory>;
  /** n8n's second pass (the five-way filter). */
  filter: (subject: string, body: string) => Promise<UntrackedCategory>;
  /** Post to a Slack channel (name or ID). */
  post?: (channel: string, text: string) => Promise<void>;
  /** EmailBison PATCH /api/replies/{id}/mark-as-interested, with the workspace's own key. */
  markInterested: (teamId: number, replyId: number) => Promise<void>;
  /** Does this client want interested leads in its Slack channel (portal notification settings)? */
  clientWantsSlack: (wsRec: string) => Promise<boolean>;
  jobId?: number | string;
}
export interface UntrackedResult {
  action: 'created' | 'would_create' | 'skipped';
  category?: RowCategory | 'Spam';
  recordId?: string;
  fields?: Record<string, unknown>;
  done: string[];
  problems: string[];
  message: string;
}

export async function writeUntracked(deps: UntrackedDeps, body: any): Promise<UntrackedResult> {
  const b = body && typeof body === 'object' ? body : {}, d = b.data ?? {}, r = d.reply ?? {};
  const done: string[] = [], problems: string[] = [];
  const skip = (why: string): UntrackedResult => ({ action: 'skipped', done, problems, message: `Untracked reply not written: ${why}` });
  const not = notAReply(b);
  if (not) return skip(not);
  const ws = str(b.event?.workspace_id).trim(), replyId = str(r.id).trim();
  if (!/^\d+$/.test(ws) || !/^\d+$/.test(replyId)) return skip('the workspace or reply id is missing');
  const client = (await deps.at.list(WORKSPACES, `{ID} = '${q(ws)}'`, ['Name', 'Status', 'Slack Channel'], 1))[0];
  if (!client || str(client.fields.Status) !== 'Active') return skip(`workspace ${ws} is not an active client`);
  if ((await deps.at.list(EMAILS, `{reply_message_id} = '${q(replyId)}'`, [EF.replyId], 1)).length) return skip(`reply ${replyId} is already in Emails`);
  const from = `${str(r.from_name) || str(r.from_email_address) || 'someone'} (${str(client.fields.Name) || `workspace ${ws}`})`;
  if (!deps.live) {
    return { action: 'would_create', done, problems, message: `Dry run: would classify the untracked reply from ${from} and write its Emails row (Interested: also #bison-replies, EmailBison mark-as-interested, the client's Slack if wanted)` };
  }
  // Two webhooks for one reply never make two rows.
  const claimed = await deps.db.query(`INSERT INTO untracked_write_claims (reply_id, job_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [replyId, str(deps.jobId)]);
  if (!claimed.rowCount) return skip(`reply ${replyId} is being written by another job`);
  const subject = str(r.email_subject), text = replyText(r);
  let category: RowCategory | 'Spam' = await deps.sentiment(subject, text);
  if (category !== 'Interested') {
    const second = await deps.filter(subject, text);
    category = second === 'Interested' ? 'Not Sure' : second;
  }
  if (category === 'Spam') return { action: 'skipped', category, done, problems, message: `Untracked reply from ${from}: spam / promotion / cold email, not written` };
  const fields = untrackedRow(b, client.id, category);
  const recordId = await deps.at.create(EMAILS, fields);
  done.push(`Emails row ${recordId} (${category})`);
  if (category === 'Interested') {
    const t = slackTexts(b);
    // n8n posts in the client's channel only after the #bison-replies post went out.
    let internalOk = false;
    if (!deps.post) problems.push('no Slack bot token: #bison-replies not posted');
    else { try { await deps.post(BISON_REPLIES, t.internal); internalOk = true; done.push('#bison-replies'); } catch (e) { problems.push(`#bison-replies: ${String((e as Error).message).slice(0, 120)}`); } }
    try { await deps.markInterested(Number(ws), Number(replyId)); done.push('marked interested in EmailBison'); } catch (e) { problems.push(`EmailBison mark-as-interested: ${String((e as Error).message).slice(0, 120)}`); }
    if (internalOk && deps.post && str(client.fields.Name) !== 'Dulcy') {
      const raw = str(client.fields['Slack Channel']).trim();
      const channel = /\b([CG][A-Z0-9]{8,})\b/.exec(raw)?.[1] ?? raw;
      try {
        if (!channel) done.push('client Slack: no channel set');
        else if (!await deps.clientWantsSlack(client.id)) done.push('client Slack: the client does not want interested leads there');
        else { await deps.post(channel, t.client); done.push('client Slack'); }
      } catch (e) { problems.push(`client Slack: ${String((e as Error).message).slice(0, 120)}`); }
    }
  }
  return { action: 'created', category, recordId, fields, done, problems, message: `Untracked reply from ${from} written (${category}): ${done.join(', ')}${problems.length ? `; problems: ${problems.join('; ')}` : ''}` };
}

export const untrackedWriteStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const live = !ctx.dryRun;
  if (live && !cfg.anthropicApiKey) throw new PermanentError('no ANTHROPIC_API_KEY on the server (the untracked filter needs it)');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const replyId = str((ctx.job.input.body as any)?.data?.reply?.id);
  const claude = live ? createClaude({ tag: { agent: 'Echo', job: 'untracked reply' }, apiKey: cfg.anthropicApiKey!, model: cfg.echoModel, baseURL: cfg.anthropicBaseUrl }) : null;
  const sentiment = (subject: string, body: string) => ctx.paid({
    callKey: `untracked-sentiment:${replyId}`, provider: 'anthropic', units: 1,
    run: async () => (await claude!.structured(SentimentSchema, [UNTRACKED_SENTIMENT_PROMPT], '', sentimentInput(subject, body), 'low')).category,
    dryRunResult: () => 'Not Sure' as SentimentCategory,
  });
  const filter = (subject: string, body: string) => ctx.paid({
    callKey: `untracked-filter:${replyId}`, provider: 'anthropic', units: 1,
    run: async () => (await claude!.structured(UntrackedSchema, [UNTRACKED_FILTER_PROMPT], '', untrackedInput(subject, body), 'low')).category,
    dryRunResult: () => 'Not Sure' as UntrackedCategory,
  });
  const slack = cfg.slackBotToken ? createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl }) : null;
  const { slackWanted } = await import('../hq/portalNotify.js');
  const r = await writeUntracked({
    at, db: ctx.db, live, sentiment, filter, jobId: ctx.job.id,
    ...(slack ? { post: async (channel: string, text: string) => { await slack.post(channel, text); } } : {}),
    markInterested: async (teamId, id) => { await bisonForTeam(cfg, cfg.bounceCheckKey, teamId).raw('PATCH', `/api/replies/${id}/mark-as-interested`); },
    clientWantsSlack: (wsRec) => slackWanted(ctx.db, [wsRec], 'interested'),
  }, ctx.job.input.body);
  if (r.action === 'created') {
    await logActivity(cfg, { event: r.message, type: 'Info', agent: 'Echo', jobId: ctx.job.id }, at).catch(() => undefined);
    // n8n's "Tell engine: reply": Echo picks the new row up at once (it drafts; nothing is sent without approval).
    const { seanIsOn } = await import('../instant/jobs.js');
    if (seanIsOn(cfg)) { const { trigger } = await import('../instant/trigger.js'); await trigger(ctx.db, cfg, { kind: 'sean.draft', recordId: 'sean', reason: `inbox.untracked_write ${ctx.job.id}` }); }
  }
  return { message: r.message, action: r.action, category: r.category, recordId: r.recordId, dryRun: !live, done: r.done, problems: r.problems };
};
