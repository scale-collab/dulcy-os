// New posts to client Slack channels from chat (Alex 2026-12-01: "can we get out this video to the clients for a client
// update"; Atlas had no tool, so Alex copied and pasted). draft_slack_post (Ada, Atlas, Echo; the owner's own chat only)
// resolves the channels from Airtable Workspace IDs → "Slack Channel" (Status Active, Dulcy's own workspace left out),
// saves ONE card (hq_chat_sends, channel 'slack_post') with the exact message and the channel list, and posts nothing.
// Only the owner's tap on Send (chatSend.ts sendDraft) posts it, once per channel, through the Dulcy Agents bot: draft →
// sending is one atomic UPDATE (the card's receipt), so a double tap never posts twice. Each channel's result (posted, or
// failed and why, e.g. not_in_channel) is kept on the card and written to hq_agent_writes.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { channelIdOf } from './slackWatch.js';
import type { SlackClient } from '../providers/slack.js';

export const SLACK_POST_AGENTS = ['Ada', 'Atlas', 'Echo'];
export const DRIVE_NOTE = "Make sure the Drive link is shared as 'anyone with the link'.";
const WS = 'tblcjRBGJEWh5KgOt';

export interface PostTarget { client: string; channel: string }
export interface PostResult extends PostTarget { ok: boolean; ts?: string; error?: string }

const norm = (x: unknown) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const ALL = new Set(['all', 'all active clients', 'all clients']);
const names = (x: unknown): string[] => (Array.isArray(x) ? x : typeof x === 'string' ? x.split(/\s*,\s*/) : []).map((v) => String(v).trim()).filter((v) => v && !ALL.has(norm(v))).slice(0, 50);

/** Pick a client by name: exact (ignoring case and punctuation), else the one whose name contains it. */
function pick(all: PostTarget[], want: string): PostTarget {
  const w = norm(want);
  const exact = all.filter((c) => norm(c.client) === w);
  if (exact.length === 1) return exact[0];
  const part = all.filter((c) => norm(c.client).includes(w));
  if (part.length === 1) return part[0];
  if (!part.length) throw new Error(`"${want}" is not an Active client with a Slack channel (Active: ${all.map((c) => c.client).join(', ') || 'none'})`);
  throw new Error(`"${want}" matches ${part.map((c) => c.client).join(', ')}: name one`);
}

/** The agent's draft: the message and the channels, checked and saved as one card. Nothing is posted. */
export async function draftSlackPost(db: Db, at: Pick<HqAirtable, 'list'> | undefined, ctx: { agent: string; threadId: number; userId: number; owner: boolean; asked: boolean }, input: any) {
  if (!ctx.owner || ctx.asked) throw new Error('Slack posts to clients are drafted in Alex\'s own chat only');
  if (!SLACK_POST_AGENTS.includes(ctx.agent)) throw new Error('client Slack posts are Ada\'s, Atlas\'s and Echo\'s');
  if (!at) throw new Error('The database is not connected on this server (the client channels are on the client records → Slack Channel)');
  const text = String(input?.text ?? '').replace(/\r/g, '').trim().slice(0, 4000);
  if (text.length < 2) throw new Error('text is needed');
  const { DULCY_WS } = await import('./salesInsights.js');
  const rows = await at.list(WS, `AND({Status}='Active',{Slack Channel}!='')`, ['Name', 'Status', 'Slack Channel'], 200, { byName: true });
  const all: PostTarget[] = rows.filter((r) => r.id !== DULCY_WS)
    .map((r) => ({ client: String(r.fields.Name ?? '').trim(), channel: channelIdOf(r.fields['Slack Channel']) }))
    .filter((c) => c.client && c.channel);
  if (!all.length) throw new Error('no Active client has a Slack channel in Workspace IDs');
  const only = names(input?.clients);
  let targets = only.length ? only.map((n) => pick(all, n)) : [...all];
  const excluded = names(input?.exclude).map((n) => pick(all, n));
  targets = targets.filter((t, i) => targets.findIndex((x) => x.channel === t.channel) === i && !excluded.some((e) => e.channel === t.channel));
  if (!targets.length) throw new Error('no channels left to post to');
  const drive = /\b(drive|docs)\.google\.com\//i.test(text);
  const payload = { to: `${targets.length} client channel${targets.length === 1 ? '' : 's'}`, subject: '', body: text, targets, excluded: excluded.map((e) => e.client), ...(drive ? { note: DRIVE_NOTE } : {}) };
  const id = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by) VALUES ($1,$2,'slack_post',$3,$4) RETURNING id`,
    [ctx.threadId, ctx.agent, JSON.stringify(payload), ctx.userId])).rows[0].id);
  return {
    source: 'Slack (draft, not posted)', card: `send:${id}`, note: `post #${id} to ${targets.length} channels ready: Alex taps Send`,
    data: { draft: id, channels: targets.map((t) => t.client), excluded: payload.excluded, posted: false, ...(drive ? { reminder: DRIVE_NOTE } : {}),
      note: 'One card is shown in this chat with the message, the channels, Send, Edit and Cancel. Nothing is posted until Alex taps Send. Tell him that.' },
  };
}

/** Alex's tap, after the card was claimed (draft → sending): one post per channel, each result kept. */
export async function postToChannels(db: Db, slack: Pick<SlackClient, 'post'>, card: { id: number; agent: string; threadId: number | null; by: string }, text: string, targets: PostTarget[]): Promise<PostResult[]> {
  const out: PostResult[] = [];
  for (const t of targets) {
    try { out.push({ ...t, ok: true, ts: (await slack.post(t.channel, text)).ts }); } catch (e) {
      const m = String((e as Error).message ?? e);
      out.push({ ...t, ok: false, error: (/refused: (\S+)/.exec(m)?.[1] ?? m).slice(0, 200) });
    }
  }
  await db.query(`INSERT INTO hq_agent_writes (agent, by_name, thread_id, action, target, label, before, after, undo) VALUES ($1,$2,$3,'slack_post',$4,$5,NULL,$6,NULL)`,
    [card.agent, card.by.slice(0, 80), card.threadId, `send:${card.id}`, `Slack post to ${out.filter((r) => r.ok).length}/${out.length} client channels`, JSON.stringify({ text, results: out })]);
  return out;
}

export const DRAFT_SLACK_POST_TOOL = {
  name: 'draft_slack_post',
  description: 'Draft a NEW message to one or more client Slack channels (a client update, a video link). Channels come from Airtable Workspace IDs → Slack Channel, Active clients only. clients: "all" (default, every Active client) or a list of client names; exclude: client names to leave out (only when Alex says so). It is NOT posted: one card shows the message and the channels with Send, Edit and Cancel; only Alex\'s tap posts it, once per channel, by the Dulcy bot.',
  input_schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The whole message, plain text (Slack formatting ok)' },
      clients: { type: 'array', items: { type: 'string' }, description: 'Client names to post to. Leave out (or ["all"]) for every Active client.' },
      exclude: { type: 'array', items: { type: 'string' }, description: 'Client names to leave out, only when Alex says so' },
    },
    required: ['text'], additionalProperties: false,
  },
} as const;
export const SLACK_POST_GUIDE = '- New posts to client Slack channels: you never post. When Alex asks to send something to clients in Slack, write it with draft_slack_post (all Active clients unless he names some or says to leave one out); it shows as one card with Send, and only his tap posts it. Do not open or describe a linked video; for a Google Drive link the card reminds him to share it as "anyone with the link".';
