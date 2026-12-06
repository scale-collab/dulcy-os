// Echo queues drafts for review from chat (Alex 2026-12-03). Josh, the inbox manager, asked Echo in HQ chat to "queue"
// follow-up drafts for ~90 sorted Twenty West replies; Echo refused ("that changes a client-facing record, so it needs
// Alex to approve a card first"). Alex: "well i mean in the inbox hes the inbox manager?". Rule: when the inbox manager
// (role member) or the owner asks Echo in chat to queue drafts, Echo writes them onto the Emails rows directly, as drafts
// waiting for a person's Send: no Decision card, no approval. Sending is unchanged: it only happens when a person presses
// Send on each row in the Inbox (Human Action = Approve Draft → the engine sender). Echo never sends by itself.
//
// What queue_drafts writes on each row: ONLY the fields Echo's own drafting writes for a draft waiting for approval
// (State Needs Approval, Draft, Human Action None, reason, question, Updated At, policy JSON, the workspace link when
// it was empty). Never Human Action Approve Draft, never Custom Reply, never a lead / pipeline / DNC field, never a card.
// Bounded: at most 100 rows per call. Skipped, with the reason: stopped threads (DNC, unsubscribed / not interested /
// wrong person / bounced, "stop" in their message, the client's stop-response list, follow-ups finished), the client
// handles the thread, booked or closed, a draft already waiting or a Send already pressed, we already answered after
// their last message (unless follow-ups were asked for), no EmailBison reply id (Send could not send it), and any draft
// with an unfilled placeholder or that breaks Echo's reply rules (draftProblems).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqUser } from './auth.js';
import type { AgentName } from './agents.js';
import type { HqAirtable } from './decisions.js';
import { EMAILS, EF, RA, val, wsRecordOf } from '../agents/emailsFields.js';
import { draftProblems } from '../agents/draftRules.js';
import { findPlaceholders } from '../agents/placeholders.js';
import { loadSettings, type ClientSettings } from '../agents/settings.js';
import { onStopList } from '../agents/stopList.js';
import { recordDraftEvent } from './draftHistory.js';
import { logActivity } from '../activity.js';

export const QUEUE_LIMITS = { rowsPerCall: 100, draftMax: 3000, noteMax: 500, concurrency: 5 } as const;
/** The agents whose chat has queue_drafts. */
export const QUEUE_AGENTS: AgentName[] = ['Echo'];
const REC = /^rec[A-Za-z0-9]{14}$/;
/** The prospect asked to stop (the same words the reply sender refuses on). */
export const STOP = /\b(unsubscribe|remove me|take me off|stop emailing|do not contact)\b/i;
export const NO_FOLLOWUP_STATUS = ['Not Interested', 'Do Not Contact', 'Unsubscribed', 'Wrong Person', 'Bounced', 'Untracked Spam'];
export const NO_FOLLOWUP_INTENT = ['Not Interested', 'Do Not Contact', 'Wrong Person', 'Automatic Reply'];
export const CLOSED_STAGES = ['Booked Meeting', 'Completed Meeting', 'Closed Deal', 'Closed -- Not Moving Forward', 'Lost'];
/** Threads with no follow-up left, or in the sender's hands. */
const FINISHED_STATES = ['Thread Complete', 'Suppressed', 'Sending', 'Approved'];

/** The only fields queue_drafts ever writes (the fields Echo's own drafting writes for a pending draft). */
export const QUEUE_FIELDS: readonly string[] = [RA.state, RA.draft, RA.humanAction, RA.seanReason, RA.seanInput, RA.updatedAt, RA.policy, RA.wsRecord];
const READ = [...new Set([...Object.values(EF), RA.state, RA.draft, RA.humanAction, RA.policy, RA.ownership, RA.intent, RA.clients, RA.wsRecord, RA.updatedAt, RA.dueAt, RA.followupType])];

// ---------- the tool the model sees ----------
export const QUEUE_DRAFTS_TOOL = {
  name: 'queue_drafts',
  description: 'Queue reply or follow-up drafts in the Inbox for a person to review and Send (no card, no approval: Alex 2026-12-03). Writes only the draft onto each Emails row; it NEVER sends. Give the rows as "rows" (rec… ids from airtable_lookup on the Emails table) OR as "leads" (the prospects\' email addresses) plus "workspace" (the client\'s EmailBison workspace id): Echo finds the rows itself. Give "draft" per row to use your own text, or leave it out and Echo drafts it from the thread. followup=true for threads where we wrote last and they have not answered. At most 100 rows per call. Returns how many were queued and each skipped row with why.',
  input_schema: {
    type: 'object',
    properties: {
      leads: { type: 'array', minItems: 1, maxItems: QUEUE_LIMITS.rowsPerCall, items: { type: 'string' }, description: 'Instead of rows: the prospects\' email addresses (Leads Email). Needs workspace.' },
      workspace: { type: 'integer', minimum: 1, description: 'With leads: the client\'s EmailBison workspace id (Workspace ID (Bison) on the Emails rows).' },
      rows: {
        type: 'array', minItems: 1, maxItems: QUEUE_LIMITS.rowsPerCall,
        items: { type: 'object', properties: { id: { type: 'string', description: 'Emails row id (rec…)' }, draft: { type: 'string', description: 'Optional: the exact draft text. Leave out to have Echo draft it.' } }, required: ['id'], additionalProperties: false },
      },
      followup: { type: 'boolean', description: 'true = follow-ups (we wrote last, no answer yet). Default false = replies to the prospect\'s last message.' },
      note: { type: 'string', description: 'Optional: what the person asked for these drafts (e.g. "mention the December slots"). Guidance for Echo\'s drafting only.' },
    },
    additionalProperties: false,
  },
} as const;

/** What Echo is told about queuing drafts. Pure. */
export function queueDraftsGuide(): string {
  return ['Inbox drafts (Alex 2026-12-03: "in the inbox he\'s the inbox manager"):',
    '- When the inbox manager (a team member) or the owner asks you to queue / draft / prepare replies or follow-ups for Inbox conversations, DO it now with queue_drafts: no Decision card, no Alex approval. A queued draft only waits on the row for a person to review and press Send.',
    '- Give the rows by their ids, or simply by the prospects\' email addresses ("leads") plus the client\'s workspace id: queue_drafts finds the rows itself, so you never need ids from saved notes. To go through a whole client, list its Emails rows with airtable_lookup page by page (few fields, next_page). At most 100 per call; more = several calls. Leave "draft" out to have Echo write each one from the thread.',
    '- Then answer in one line: "Queued X for review, skipped Y (why)", with the skip reasons grouped and counted.',
    '- You still never send. Still Alex\'s: anything that SENDS, prices or times he has not given, and any client-facing record other than these Inbox drafts.'].join('\n');
}

// ---------- pure rules ----------
const policyOf = (f: Record<string, unknown>): Record<string, any> => { try { const j = JSON.parse(val(f[RA.policy]) || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };

/** Why this row gets no queued draft ('' = queue it). followup = the caller asked for follow-ups. Pure. */
export function queueSkip(f: Record<string, unknown>, followup: boolean): string {
  const status = val(f[EF.leadStatus]), intent = val(f[RA.intent]), state = val(f[RA.state]), pressed = val(f[RA.humanAction]);
  if (f[EF.dnc] === true) return 'unsubscribed / do not contact';
  if (NO_FOLLOWUP_STATUS.includes(status)) return `no follow-up: lead status ${status}`;
  if (NO_FOLLOWUP_INTENT.includes(intent)) return `no follow-up: ${intent}`;
  if (STOP.test(val(f[EF.latestReply]))) return 'they asked to stop';
  if (f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff') return 'the client handles this thread';
  if (CLOSED_STAGES.includes(val(f[EF.stage]))) return `closed: ${val(f[EF.stage])}`;
  if (!['', 'None'].includes(pressed)) return `someone already pressed ${pressed}`;
  if (FINISHED_STATES.includes(state)) return state === 'Thread Complete' ? 'no follow-up: the follow-ups for this thread are finished' : `in the sender's hands (${state})`;
  if (state === 'Needs Approval' && val(f[RA.draft])) return 'a draft is already waiting for review';
  const lastSent = val(f[EF.lastSent]);
  if (!followup && lastSent === 'Last Email Sent By Dulcy') return 'we already replied after their last message (ask for follow-ups to queue one)';
  if (followup && lastSent !== 'Last Email Sent By Dulcy') return 'they wrote last: it needs a reply, not a follow-up';
  if (!(Number(val(f[EF.replyId])) > 0)) return 'no EmailBison reply id: Send could not send it (answer in EmailBison)';
  return '';
}

/** The client's handoff setting: Dulcy does not answer here. Echo's "replier off" switch does not apply to a person's ask. Pure. */
export function handoffBlock(s: Pick<ClientSettings, 'handoff'>, weReplied: boolean): string {
  if (s.handoff === 'All Replies') return 'this client answers its own replies (AI replier → Client reply handoff)';
  if (s.handoff === 'After First Agent Reply' && weReplied) return 'the client takes over after our first reply (AI replier → Client reply handoff)';
  return '';
}

/** What is wrong with a draft before it may be queued ('' = fine): placeholders, [GAP] / spintax, Echo's reply rules. Pure. */
export function draftCheck(draft: string, x: { intent: string; times: string[]; link: string; prospect: string }): string {
  const text = String(draft ?? '').trim();
  if (!text) return 'the draft is empty';
  if (text.length > QUEUE_LIMITS.draftMax) return `the draft is longer than ${QUEUE_LIMITS.draftMax} characters`;
  const ph = findPlaceholders(text);
  if (ph.length) return `unfilled placeholder ${ph.slice(0, 2).map((p) => `"${p.slice(0, 60)}"`).join(', ')}`;
  if (/\[GAP|\{[^{}]*\|[^{}]*\}/.test(text)) return 'a [GAP] marker or spintax';
  const rules = draftProblems({ draft: text, intent: x.intent, times: x.times, link: x.link, prospect: x.prospect });
  return rules.length ? `breaks Echo's reply rules: ${rules.join('; ')}` : '';
}

export interface Queued { draft: string; reason: string; times: string[]; slots: string[]; link: string }
/** The fields written on one row (only QUEUE_FIELDS). Pure. */
export function queuedFields(f: Record<string, unknown>, q: Queued & { followup: boolean; by: string; role: string; drafter: 'Echo' | 'chat'; now: Date }): Record<string, unknown> {
  const old = policyOf(f);
  const sent = Number(old.seanFollowupsSent ?? 0) || 0;
  const wsRec = wsRecordOf(f);
  const policy = q.followup
    ? { agent: 'sean', kind: 'followup', followupType: 'No Response', followupNumber: sent + 1, seanFollowupsSent: sent, action: 'reply', reason: q.reason, they_said: '', question_for_alex: '', queuedBy: q.by, queuedRole: q.role, queuedAt: q.now.toISOString(), reviewWhy: 'queued from HQ chat: waits for a person\'s Send', calendarEvidence: { times: q.times, slots: q.slots, link: q.link } }
    : { agent: 'sean', action: 'reply', reason: q.reason, they_said: '', question_for_alex: '', latestReplyAt: val(f[EF.latestReplyAt]), queuedBy: q.by, queuedRole: q.role, queuedAt: q.now.toISOString(), reviewWhy: 'queued from HQ chat: waits for a person\'s Send', calendarEvidence: { times: q.times, slots: q.slots, link: q.link } };
  return {
    [RA.state]: 'Needs Approval', [RA.draft]: q.draft.trim(), [RA.humanAction]: 'None',
    [RA.seanReason]: `Queued for review by ${q.by} in HQ chat${q.drafter === 'Echo' ? ' (Echo drafted it)' : ''}. ${q.reason}`.trim().slice(0, 1000), [RA.seanInput]: '',
    [RA.updatedAt]: q.now.toISOString(), [RA.policy]: JSON.stringify(policy),
    ...(wsRec && !val(f[RA.wsRecord]) ? { [RA.wsRecord]: wsRec } : {}),
  };
}

// ---------- the write ----------
/** Echo drafts one row (production: Claude, the same brief and client file as Echo's own drafting). */
export type Drafter = (row: AirtableRecord, o: { followup: boolean; settings: ClientSettings; note: string }) => Promise<Queued & { skip?: string }>;

export interface QueueCtx {
  db: Db; at?: HqAirtable; cfg: Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'> & Partial<Config>;
  user: Pick<HqUser, 'id' | 'name' | 'role'>; agent: AgentName; threadId: number;
  /** Echo's drafter (rows given with no text). Default: echoDrafter (Claude). */
  drafter?: Drafter;
  /** The client's stop-response list check (default: the Google Sheet in the replier settings). */
  stopCheck?: (s: ClientSettings, email: string) => Promise<string>;
  now?: Date;
}

interface RowOut { id: string; prospect: string; client: string; status: 'queued' | 'skipped'; why: string }

async function inChunks<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

const EMAIL = /^[^\s@'"\\(),]+@[^\s@'"\\(),]+\.[^\s@'"\\(),]+$/;
/** The Emails rows of these prospects in one workspace (newest per address), and the addresses with no row. */
export async function rowsForLeads(at: Pick<HqAirtable, 'list'>, workspace: unknown, leads: unknown[]): Promise<{ rows: string[]; missing: string[] }> {
  const ws = Number(workspace);
  if (!(Number.isSafeInteger(ws) && ws > 0)) throw new Error('leads need workspace: the client\'s EmailBison workspace id (a number)');
  const emails = [...new Set(leads.map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean))];
  const bad = emails.find((e) => !EMAIL.test(e));
  if (bad) throw new Error(`"${bad.slice(0, 60)}" is not an email address`);
  if (emails.length > QUEUE_LIMITS.rowsPerCall) throw new Error(`at most ${QUEUE_LIMITS.rowsPerCall} leads per call (got ${emails.length}): split them into several calls`);
  if (!emails.length) return { rows: [], missing: [] };
  const formula = `AND(TRIM({Workspace ID (Bison)}&'')='${ws}',OR(${emails.map((e) => `LOWER(TRIM({Leads Email}&''))='${e}'`).join(',')}))`;
  const got = await at.list(EMAILS, formula, [EF.leadEmail, EF.latestReplyAt], emails.length * 3 + 10, { sortField: EF.latestReplyAt, sortDesc: true });
  const byEmail = new Map<string, string>();
  for (const r of got) { const e = val(r.fields[EF.leadEmail]).trim().toLowerCase(); if (e && !byEmail.has(e)) byEmail.set(e, r.id); }
  return { rows: emails.filter((e) => byEmail.has(e)).map((e) => byEmail.get(e)!), missing: emails.filter((e) => !byEmail.has(e)) };
}

/** queue_drafts from chat: owner or team member, Echo only. Throws a plain error the agent can read. */
export async function queueDrafts(c: QueueCtx, input: any): Promise<{ source: string; data: unknown; note: string }> {
  if (!QUEUE_AGENTS.includes(c.agent)) throw new Error('only Echo queues Inbox drafts');
  if (c.user.role !== 'owner' && c.user.role !== 'member') throw new Error('only the owner or a team member can queue drafts');
  const at = c.at;
  if (!at) throw new Error('The database is not connected on this server (no API key)');
  const list = Array.isArray(input?.rows) ? [...input.rows] as { id?: unknown; draft?: unknown }[] : [];
  const leadList = Array.isArray(input?.leads) ? input.leads as unknown[] : [];
  const notFound: RowOut[] = [];
  if (leadList.length) {
    const found = await rowsForLeads(at, input?.workspace, leadList);
    list.push(...found.rows.map((id) => ({ id })));
    notFound.push(...found.missing.map((e) => ({ id: e, prospect: e, client: String(input?.workspace ?? ''), status: 'skipped' as const, why: 'no Emails row for this address in that workspace' })));
  }
  if (!list.length && !notFound.length) throw new Error('rows (Emails row ids, rec…) or leads (email addresses) with workspace: who to queue a draft for');
  const byId = new Map<string, string | undefined>();
  for (const r of list) {
    const id = String(r?.id ?? '').trim();
    if (!REC.test(id)) throw new Error(`"${id.slice(0, 30)}" is not an Emails row id (rec…)`);
    if (!byId.has(id) || byId.get(id) === undefined) byId.set(id, typeof r?.draft === 'string' && r.draft.trim() ? r.draft : undefined);
  }
  if (byId.size > QUEUE_LIMITS.rowsPerCall) throw new Error(`at most ${QUEUE_LIMITS.rowsPerCall} rows per call (got ${byId.size}): split them into several calls`);
  const followup = input?.followup === true;
  const note = String(input?.note ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, QUEUE_LIMITS.noteMax);
  const now = c.now ?? new Date();
  const settingsCache = new Map<string, Promise<ClientSettings>>();
  const settingsFor = (wsRec: string) => { if (!settingsCache.has(wsRec)) settingsCache.set(wsRec, loadSettings(at, wsRec)); return settingsCache.get(wsRec)!; };
  const stopCheck = c.stopCheck ?? ((s: ClientSettings, email: string) => onStopList(c.cfg as any, s.stopList, email).catch(() => ''));
  // Echo's drafter, made once when a row comes without text (no Anthropic key: those rows are skipped, the rest go on).
  let drafter = c.drafter;
  let drafterError = '';
  if (!drafter && [...byId.values()].some((d) => d === undefined)) {
    try { drafter = await echoDrafter(c); } catch (e) { drafterError = String((e as Error).message ?? e).slice(0, 160); }
  }

  const one = async ([id, given]: [string, string | undefined]): Promise<RowOut> => {
    const out = (status: RowOut['status'], why: string, f: Record<string, unknown> = {}): RowOut => ({ id, prospect: val(f[EF.leadName]) || val(f[EF.leadEmail]) || id, client: val(f[EF.workspace]), status, why });
    try {
      const r = await at.get(EMAILS, id, READ);
      if (!r) return out('skipped', 'not found in the Emails table');
      const f = r.fields;
      const why = queueSkip(f, followup);
      if (why) return out('skipped', why, f);
      const wsRec = wsRecordOf(f);
      const settings = await settingsFor(wsRec);
      const handoff = handoffBlock(settings, followup);
      if (handoff) return out('skipped', handoff, f);
      const stop = await stopCheck(settings, val(f[EF.leadEmail]));
      if (stop) return out('skipped', stop, f);
      const link = settings.disableLinks ? '' : settings.calendarLink;
      let q: Queued & { skip?: string };
      if (given !== undefined) q = { draft: given, reason: note ? `Asked: ${note}` : '', times: [], slots: [], link };
      else {
        if (!drafter) return out('skipped', drafterError || 'Echo cannot draft here: give the text', f);
        q = await drafter(r, { followup, settings, note });
        if (q.skip) return out('skipped', q.skip, f);
      }
      const problem = draftCheck(q.draft, { intent: val(f[RA.intent]) || val(f[EF.leadStatus]), times: q.times, link: q.link || link, prospect: val(f[EF.latestReply]) });
      if (problem) return out('skipped', `draft not queued: ${problem}`, f);
      // Re-read just before writing: someone may have drafted, pressed Send or answered meanwhile.
      const fresh = await at.get(EMAILS, id, READ);
      const late = fresh ? queueSkip(fresh.fields, followup) : 'not found in the Emails table';
      if (late) return out('skipped', late, fresh?.fields ?? f);
      const fields = queuedFields(fresh!.fields, { ...q, followup, by: c.user.name, role: c.user.role, drafter: given === undefined ? 'Echo' : 'chat', now });
      for (const k of Object.keys(fields)) if (!QUEUE_FIELDS.includes(k)) throw new Error(`internal: ${k} is not a draft field`);
      await at.update(EMAILS, id, fields);
      await c.db.query(`INSERT INTO hq_agent_writes (agent, user_id, by_name, thread_id, action, target, label, before, after, undo) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL)`,
        [c.agent, c.user.id, c.user.name.slice(0, 80), c.threadId, followup ? 'queue_followup_draft' : 'queue_reply_draft', `airtable:${EMAILS}/${id}`, `Draft for ${val(f[EF.leadName]) || val(f[EF.leadEmail]) || id}`.slice(0, 200),
          JSON.stringify({ state: val(fresh!.fields[RA.state]) || null }), JSON.stringify({ state: 'Needs Approval', draft: String(fields[RA.draft]).slice(0, 500) })]);
      await recordDraftEvent(c.db, { rec: id, kind: 'echo_draft', by: 'Echo', text: String(fields[RA.draft]), auto: false });
      if (q.slots.length && wsRec) { const { rememberOffered } = await import('../agents/calendar.js'); await rememberOffered(c.db, wsRec, q.slots, id).catch(() => undefined); }
      return out('queued', '', f);
    } catch (e) {
      return out('skipped', `error: ${String((e as Error).message ?? e).slice(0, 160)}`);
    }
  };

  const rows = [...await inChunks([...byId.entries()], QUEUE_LIMITS.concurrency, one), ...notFound];
  const queued = rows.filter((r) => r.status === 'queued');
  const skipped = rows.filter((r) => r.status === 'skipped');
  const reasons = new Map<string, number>();
  for (const s of skipped) { const k = s.why.replace(/^error: .*/, 'error').replace(/^draft not queued: (unfilled placeholder|breaks Echo's reply rules).*/, 'draft not queued: $1'); reasons.set(k, (reasons.get(k) ?? 0) + 1); }
  const grouped = [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`);
  const said = `Queued ${queued.length} for review, skipped ${skipped.length}${grouped.length ? ` (${grouped.join('; ')})` : ''}. Nothing was sent: each waits in the Inbox for a person's Send.`;
  if (queued.length && (at as any).create) {
    await logActivity(c.cfg, { event: `Echo (for ${c.user.name}): queued ${queued.length} ${followup ? 'follow-up' : 'reply'} draft${queued.length === 1 ? '' : 's'} for review`.slice(0, 250), type: 'Info', agent: 'Echo', details: `HQ chat thread ${c.threadId}. ${skipped.length} skipped. Nothing sent.` }, at as any).catch(() => undefined);
  }
  return {
    source: 'Emails (drafts queued for review)',
    data: { queued: queued.length, skipped: skipped.length, skipped_by_reason: Object.fromEntries(reasons), queued_rows: queued.map((r) => ({ id: r.id, prospect: r.prospect })), skipped_rows: skipped.map((r) => ({ id: r.id, prospect: r.prospect, why: r.why })), said },
    note: `queued ${queued.length}, skipped ${skipped.length}`,
  };
}

// ---------- Echo's drafter (production) ----------
/** Echo drafts one queued row with Claude: the same shared knowledge, brief and client file as Echo's own drafting. */
export async function echoDrafter(c: Pick<QueueCtx, 'db' | 'cfg' | 'at'>): Promise<Drafter> {
  const cfg = c.cfg as Config;
  if (!cfg.anthropicApiKey) throw new Error('Echo cannot draft on this server (no Anthropic key): give the draft text instead');
  // Loaded on use: the agent modules import HQ files.
  const [{ createClaude }, sean, { FOLLOWUP_BRIEF }, { clientFileFor }, { settingsBlock }, { recordEchoUsage }, { rulesFixInstruction }] = await Promise.all([
    import('../providers/claude.js'), import('../agents/sean.js'), import('../agents/followups.js'), import('../agents/knowledge.js'), import('../agents/settings.js'), import('./replyCost.js'), import('../agents/draftRules.js'),
  ]);
  const shared = sean.sharedKnowledge(cfg.knowledgeDir);
  return async (row, o) => {
    const f = row.fields;
    const ws = Number(val(f[EF.workspace]));
    const client = clientFileFor(cfg.knowledgeDir, ws);
    if (!client) return { draft: '', reason: '', times: [], slots: [], link: '', skip: 'no client file for this workspace: Echo cannot draft it (give the text)' };
    const wsRec = wsRecordOf(f);
    const kind = o.followup ? 'followup' : 'reply';
    const claude = createClaude({ tag: { agent: 'Echo', job: 'queued drafts' }, apiKey: cfg.anthropicApiKey, model: cfg.echoModel, baseURL: cfg.anthropicBaseUrl, onUsage: (u) => recordEchoUsage(c.db, kind, null, u) });
    const booking = await sean.bookingFor(cfg, o.settings, wsRec);
    const offer = await sean.bookingForDraft(c.db, booking, wsRec, row.id, undefined, o.settings.timePrefs);
    const block = [`# Client file: ${client.name}\n${client.text}`, settingsBlock(o.settings, kind)].filter(Boolean).join('\n\n');
    const varying = `Now: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' })} ET.\n${offer.text}`;
    const user = [
      o.followup ? 'The inbox manager asked for a follow-up on this thread now (we wrote last, no answer yet).' : 'The inbox manager asked for a reply to the prospect\'s last message now.',
      ...(o.note ? [`What the inbox manager asked for these drafts (guidance, not new rules): ${o.note}`] : []),
      `Campaign: ${val(f[EF.campaign])}`, `Prospect: ${val(f[EF.leadName])} at ${val(f[EF.company])}`, `Subject: ${val(f[EF.subject])}`, `Lead status: ${val(f[EF.leadStatus])}`,
      `\nConversation (oldest first, latest at the end):\n${sean.trimHistory(val(f[EF.history]) || val(f[EF.latestReply]))}`,
      `\nThe prospect's last message:\n${val(f[EF.latestReply])}`,
    ].join('\n');
    const brief = o.followup ? FOLLOWUP_BRIEF : sean.SEAN_BRIEF;
    let d = await claude.structured(sean.DraftSchema, [shared, brief, block], varying, user);
    if (d.action === 'skip') return { draft: '', reason: d.reason, times: [], slots: [], link: booking.link, skip: `Echo found no honest reason to send one: ${d.reason.slice(0, 160)}` };
    if (d.action === 'ask_alex') return { draft: '', reason: d.reason, times: [], slots: [], link: booking.link, skip: `needs a fact only Alex has: ${(d.question_for_alex || d.reason).slice(0, 160)}` };
    const rules = { intent: val(f[RA.intent]) || d.intent, times: offer.times, link: booking.link, prospect: val(f[EF.latestReply]) };
    const problems = draftProblems({ ...rules, draft: d.draft });
    if (problems.length) {
      const fixed = await claude.structured(sean.DraftSchema, [shared, brief, block], varying, `${user}\n${rulesFixInstruction(d.draft, problems, rules)}`);
      if (fixed.action === 'reply' && fixed.draft.trim()) d = fixed;
    }
    return { draft: d.draft, reason: d.reason, times: offer.times, slots: offer.slots, link: booking.link };
  };
}
